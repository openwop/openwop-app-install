#!/usr/bin/env bash
#
# Local CI gate — a trustworthy pre-merge signal that mirrors
# `.github/workflows/ci.yml`. Use it while GitHub Actions is unavailable (the
# hosted jobs currently fail at startup — an account/billing or org Actions-policy
# matter, not a code defect; see the CI note in CLAUDE.md).
#
# Runs the non-Docker, non-browser jobs (the ones that give the real signal):
#   - backend:  build (esbuild) + vitest        (testcontainers skipped, as in CI)
#   - frontend: lint (0 warnings) + build (tsc + token/CSS + vite + budgets) + vitest
#
# Browser lane (ADR 0509, Phases 3–4) — RUNS BY DEFAULT and is MANDATORY. A gate
# that silently skips the browser can go green having never opened one, so a
# missing Chromium is a HARD FAILURE, not a skip. Ports no longer block it at all:
# the lane auto-selects free ones.
#   npx playwright install chromium  the one-time setup this requires
#   OPENWOP_CI_E2E=0                 OPT OUT ON PURPOSE — for an adopter clone, an
#                                    offline machine, or a box with no browser.
#                                    Explicit and loud; never silent.
#   OPENWOP_CI_E2E_BACKEND_PORT=NNNN pin the backend port (default: auto-select
#                                    from 8080). A PINNED port that is busy is an
#                                    error — we never silently move a port you named.
#   OPENWOP_E2E_PORT=NNNN            pin the Vite port (default: auto-select from 5173)
#   npm run ci:e2e-report            did the browser lane actually run, and was it green?
#
# Still opt-in (needs Docker):
#   OPENWOP_CI_LIVE=1  backend live adapters via testcontainers
#
# Usage:  npm run ci         (or: bash scripts/ci.sh)
#         npm run ci:full    (forces e2e + live adapters)
#         npm run ci:quick   (ADR 0976: the static checks, typechecks, lint and
#                             builds only, then STOP. Not a gate: no test suite
#                             runs and nothing is recorded as gated. It is the
#                             per-merge check of a batch branch, scripts/batch.sh)
# Bypass on push: git push --no-verify
#
set -euo pipefail
# ADR 0991 — nothing the gate runs may publish to the cross-machine release bus
# (the train that RUNS this gate publishes for it, outside this process).
export OPENWOP_RELEASE_BUS=off
# ADR 1242 D7 — nothing pages from inside a gate. Every deliverer (the app's
# alert emitter and evaluate endpoint, scripts/alert-test.sh, the notifier)
# refuses while this marker is set, and every child process inherits it: the
# merge train, certify, e2e boots. A test that exercises emission clears it
# for itself (test/adr1242-*.test.ts).
export OPENWOP_IN_GATE=1

# A git hook runs with GIT_DIR (and in a linked worktree GIT_INDEX_FILE etc.)
# exported. Every fixture below that does `git init`/`git config` in a temp dir
# would then act on THIS repository instead: MEASURED 2026-10-26 from the
# pre-push hook of a linked worktree, it set core.bare=true and a fixture
# user.email on the real .git/config and failed 7 gate-tooling tests that pass
# when run by hand. The gate resolves the repo from its own path, so drop them.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# One Node for the whole gate: the major .nvmrc pins (scripts/lib/pin-node.sh says why).
# shellcheck source=lib/pin-node.sh
if [ -f "$ROOT/scripts/lib/pin-node.sh" ]; then . "$ROOT/scripts/lib/pin-node.sh"; pin_node "$ROOT"; fi
# ADR 0976 — quick mode runs no suite, so it neither queues behind a running gate
# nor registers with the broker as one.
QUICK="${OPENWOP_CI_QUICK:-0}"
# ADR 1253 P0 — when this gate was first entered, before the heavy-slot queue and
# the preflight wait (both `exec` back into this script, so it travels in the
# environment). Read once below, for the `wait` row of the stage-times log.
export CI_ENTERED_AT="${CI_ENTERED_AT:-$(date +%s)}"

# ADR 1253 D1 — has this exact commit already passed this exact gate on this
# machine (scripts/lib/gate-verdict.sh says what "exact" covers)? MEASUREMENT
# ONLY: the gate always runs, and a hit is logged as a `would-reuse` row. There
# is no mode that skips; the library's header says why.
GATE_REUSE_HIT=""
if [ -f "$ROOT/scripts/lib/gate-verdict.sh" ]; then
  # shellcheck source=lib/gate-verdict.sh
  . "$ROOT/scripts/lib/gate-verdict.sh"
  if [ "$QUICK" = 1 ]; then gate_verdict_init "$ROOT" quick "$@" || true; else gate_verdict_init "$ROOT" full "$@" || true; fi
  GATE_REUSE_HIT="$(gate_verdict_lookup)" || GATE_REUSE_HIT=""
fi

# ADR 0974 — register this gate with the Tracegate broker in OBSERVE mode: it
# waits for nothing and changes nothing; it records what the broker would have
# done. A gate inside a train is already registered by the train.
# P2: registered BEFORE the preflight wait, so a WAITING gate already makes the
# daemon's lease yield (I11). The observer watches $$, and the `exec` below keeps
# this PID; the exported OPENWOP_BROKER_OBSERVED stops a second registration
# when preflight execs back into this script.
# shellcheck source=lib/broker-observe.sh
# (Guarded: a test fixture may copy this script without the helper.)
if [ "$QUICK" != 1 ] && [ -f "$ROOT/scripts/lib/broker-observe.sh" ]; then . "$ROOT/scripts/lib/broker-observe.sh"; broker_observe gate gate "gate $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null)"; fi

# >>> heavy slot (ADR 1166 D2)
# The gate takes the machine-wide heavy slot itself. MEASURED 2026-12-01..02: 21
# of 63 gates ran "contended" because suites ran OUTSIDE the slot (ci:quick from
# a wrapper, worktree vitests), and contended gates are the ones that red on
# timing. ci:quick builds everything, so it is heavy too. `exec` keeps this PID
# (the broker observer above watches it) and makes this process `heavy.sh …`,
# which the preflight detector never counts as a suite while it waits. Under a
# holder already (a train wrapped by drain/night-run/heartbeat) heavy.sh runs
# the gate at once, so nothing acquires twice. OPENWOP_HEAVY_SLOT=off skips it;
# OPENWOP_CI_HEAVY_DONE stops the re-entry after the exec (and the preflight
# exec back into this script).
if [ "${OPENWOP_HEAVY_SLOT:-on}" != off ] && [ -z "${OPENWOP_CI_HEAVY_DONE:-}" ] && [ -f "$ROOT/scripts/heavy.sh" ]; then
  export OPENWOP_CI_HEAVY_DONE=1
  if [ "$QUICK" = 1 ]; then CI_HEAVY_STEP=ci-quick; else CI_HEAVY_STEP=ci; fi
  exec bash "$ROOT/scripts/heavy.sh" "$(basename "$ROOT"):$CI_HEAVY_STEP" -- bash "$ROOT/scripts/ci.sh" "$@"
fi
# <<< heavy slot

# Contention FIRST, before anything else runs. Since 2026-09-28 this gate WAITS
# by default behind any live suite from another checkout of this repo, under an
# atomic claim (see `scripts/preflight-suite.sh --help`). It waits by `exec`ing
# INTO preflight-suite.sh, which execs back here when clear (or after the
# OPENWOP_CI_WAIT_MAX_MIN cap, under a DEBT-3 banner; OPENWOP_CI_NO_WAIT=1 skips
# it). The exec is the point: while waiting, this process is NOT `scripts/ci.sh`,
# so another session's detector — this version or the previous one — cannot
# mistake a WAITING gate for a running suite. The first version waited inside
# this script and two waiting gates deadlocked on each other's argv.
# ADR 0976 — quick mode runs no suite, so it never queues behind one. Kept
# OUTSIDE the block below: scripts/test-preflight-suite.sh extracts that block
# by its exact first line and runs it as a mini gate.
if [ "$QUICK" = 1 ]; then OPENWOP_CI_PREFLIGHT_DONE=quick; fi
if [ -z "${OPENWOP_CI_PREFLIGHT_DONE:-}" ]; then
  # The gate's path travels in the ENVIRONMENT, not argv: an argv holding
  # `…/scripts/ci.sh` would match the detector's pattern all over again.
  OPENWOP_CI_EXEC_TARGET="$ROOT/scripts/ci.sh" exec bash "$ROOT/scripts/preflight-suite.sh" --ci-exec "$@"
fi

# ── H101: the gate must be able to say WHICH TREE it tested ──────────────────
# A gate run reads the working tree continuously — backend `tsc` builds it early,
# vitest reads `src/` throughout, the frontend build reads it again minutes later.
# Edit a file mid-run and the result corresponds to NO SINGLE TREE STATE.
#
# MEASURED 2026-08-18: a peer edited a source file ~10 minutes into a run and
# killed it themselves. Nothing here would have caught it — and that is the
# lesser half. The e2e ledger row below is keyed by `git rev-parse --short HEAD`,
# so a mutated-tree run does not merely go undetected: it is DURABLY ATTRIBUTED
# to a commit it never tested.
#
# That distinction is why this is code rather than care. Every other gap this
# repo has closed was a check that FAILED TO DETECT something. This one
# MANUFACTURES A FALSE RECORD, in the one artifact people consult later, when the
# context that would let them doubt it is gone.
#
# The fingerprint covers HEAD *and* the dirty set, because both move: a rebase or
# `git checkout` mid-run changes HEAD, an editor save changes only the porcelain.
tree_fingerprint() {
  printf '%s\n' "$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo no-head)"
  git -C "$ROOT" status --porcelain 2>/dev/null || true
}
CI_TREE_AT_START="$(tree_fingerprint | shasum -a 256 | cut -d' ' -f1)"
# ADR 1231 (review round 3): the quarantine counts an outcome as evidence about
# main's tree only if the tree was clean at START as well as at record time, on
# the same HEAD. A failed `git status` counts as dirty.
export OPENWOP_QUARANTINE_START_HEAD="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo none)"
if q_dirty="$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null)" && [ -z "$q_dirty" ]; then export OPENWOP_QUARANTINE_START_CLEAN=1; else export OPENWOP_QUARANTINE_START_CLEAN=0; fi
# Returns 0 when the tree is exactly as it was at gate start.
tree_unchanged() {
  [ "$(tree_fingerprint | shasum -a 256 | cut -d' ' -f1)" = "$CI_TREE_AT_START" ]
}

# The ONLY writer of the e2e ledger. REFUSES the row when the tree moved, rather
# than writing it with a caveat: an absent row is honest, a mis-attributed one is
# not, and a reader months from now cannot tell a caveated row from a clean one
# once it is a line in a file.
ledger_append() { # ledger_append <path> <outcome>
  if ! tree_unchanged; then
    printf '\n\033[31m✗ the working tree CHANGED during this gate run.\033[0m\n' >&2
    printf '  This result corresponds to no single tree state, so it is not evidence.\n' >&2
    printf '  The e2e ledger row is REFUSED rather than attributed to a commit that\n' >&2
    printf '  was never tested (H101). Commit or stash, then re-run.\n' >&2
    return 0
  fi
  printf '%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)" "$2" \
    >> "$1" 2>/dev/null || true
}
# Every step banner carries the gate's elapsed time (ADR 0863), so a log answers
# "where did the time go" without anyone having to re-run with timestamps.
CI_T0=$(date +%s)
# ADR 1253 P0 — each step, lane and join also lands as a row in
# <git-common-dir>/stage-times-<host>.tsv (scripts/lib/stage-times.sh). A log,
# never a gate input. (Guarded: a test fixture may copy this script without it.)
if [ -f "$ROOT/scripts/lib/stage-times.sh" ]; then
  # shellcheck source=lib/stage-times.sh
  . "$ROOT/scripts/lib/stage-times.sh"
  case "${CI_ENTERED_AT:-}" in ''|*[!0-9]*) CI_ENTERED_AT=$CI_T0 ;; esac   # an inherited non-number must not stop the gate
  stage_row wait "heavy slot + preflight" "$(( CI_ENTERED_AT - CI_T0 ))" "$(( CI_T0 - CI_ENTERED_AT ))" 0
  if [ -n "${GATE_REUSE_HIT:-}" ]; then
    stage_row would-reuse "gate (this commit was green at $GATE_REUSE_HIT)" 0 0 0
    echo "gate verdict (shadow, ADR 1253 D1): this exact commit passed this gate at $GATE_REUSE_HIT; running it again (this log never skips a gate)."
  fi
else
  stage_row() { :; }; stage_open() { :; }; stage_close() { :; }; stage_lane_enter() { :; }
fi
unset CI_ENTERED_AT   # a gate this one starts measures its own wait
step() { stage_open "$*"; CI_LAST_STEP="$*"; printf '\n\033[1m▶ %s\033[0m \033[2m[+%ss]\033[0m\n' "$*" "$(( $(date +%s) - CI_T0 ))"; }

# >>> keep-going statics (ADR 1252 D1; scripts/test-ci-statics-keep-going.sh extracts this block)
# A static check that fails no longer stops the gate on the spot. The gate records
# it and runs the remaining static checks, then stops before the first suite with
# the whole list. MEASURED 2026-12-18 (the 35-PR Campaign Studio batch): four gate
# runs in a row each stopped on ONE static failure (a pack version, the backend
# typecheck, the import closure, the frontend lint and build), so each finding
# cost a full restart. One run would have named all four.
# Only one-shot external commands go through `sc` (a `||` turns off `set -e`
# inside a function or subshell, so never wrap one of those). A failure in a step
# that is NOT wrapped still stops the gate at once, and the EXIT trap then prints
# the static failures collected so far. OPENWOP_CI_STATICS_KEEP_GOING=0 stops at
# the first failure, as before.
CI_LAST_STEP=""
STATIC_FAILS=()
sc() { # sc <command…> — run one static check; on red, record it and go on
  local rc=0
  "$@" || rc=$?
  [ "$rc" -eq 0 ] && return 0
  [ "${OPENWOP_CI_STATICS_KEEP_GOING:-1}" != 0 ] || exit "$rc"
  local cmd="$*"
  STATIC_FAILS+=("${CI_LAST_STEP:-static check} — ${cmd//$ROOT\//} (exit $rc)")
  printf '\033[31m✗ static check failed (exit %s): recorded; the gate runs the remaining static checks and stops before the suites (OPENWOP_CI_STATICS_KEEP_GOING=0 stops here)\033[0m\n' "$rc"
}
in_dir() ( cd "$1" && shift && "$@" ) # in_dir <dir> <command…> — in a subshell, so the gate's cwd never moves
sc_in() { sc in_dir "$@"; } # sc_in <dir> <command…> — sc, from <dir>
statics_summary() { # print the recorded static failures, if any (the EXIT trap calls it too)
  [ "${#STATIC_FAILS[@]}" -gt 0 ] || return 0
  printf '\n\033[1;31m✗ %s static check(s) failed:\033[0m\n' "${#STATIC_FAILS[@]}"
  printf '    %s\n' "${STATIC_FAILS[@]}"
}
statics_verdict() { # after the last static check: stop here if any failed
  [ "${#STATIC_FAILS[@]}" -gt 0 ] || return 0
  statics_summary
  STATIC_FAILS=()
  echo "The suites did not run: fix the static checks above first."
  exit 1
}
# <<< keep-going statics
skip() { printf '\n\033[2m↷ skipped %s\033[0m\n' "$*"; }

# ── DEBT-3: make a load-induced red run SELF-DIAGNOSING ────────────────────────
#
# This suite is load-sensitive and the failure is silent about its own cause.
# MEASURED 2026-08-05 on one unchanged tree: at a 15-minute load average of ~237
# (five concurrent agent sessions + Spotlight) the backend suite failed 32 files
# and Playwright 26 specs — every one a 30s hook timeout or a ~1,000,000ms
# duration. The SAME tree at load 17 was fully green. Hours went into bisecting
# and, worse, into blaming a peer's commit for it.
#
# What this does NOT do, deliberately:
#   - it does not REFUSE to run above a threshold. That moves the flake: the gate
#     becomes unavailable exactly when several sessions need it, and the bypass
#     flag it would need becomes default-on.
#   - it does not raise timeouts or cap workers. Both were tried in earlier
#     sessions and FALSIFIED — the worker cap made it strictly worse (20 files /
#     29 min), and simulated external load did not reproduce the failures.
#
# It records the load, so a red run says what it was running under. The cause is
# still a guess; the point is that the NEXT person does not spend an hour
# rediscovering that a guess is available.
LOAD_AT_START="$(uptime 2>/dev/null | sed 's/.*load average[s]*: //' || echo 'unknown')"
load_now() { uptime 2>/dev/null | sed 's/.*load average[s]*: //' || echo 'unknown'; }
# 1-minute average as an integer, for the advisory threshold. Non-numeric => 0.
load_1m_int() { load_now | cut -d, -f1 | tr -d ' ' | cut -d. -f1 | grep -E '^[0-9]+$' || echo 0; }

ci_load_note() { # printed on FAILURE only — a green run needs no excuse
  printf '\n\033[33m⚠ load context (DEBT-3):\033[0m start=[%s] now=[%s]\n' "$LOAD_AT_START" "$(load_now)"
  if [ "$(load_1m_int)" -ge 40 ]; then
    printf '   This machine is HEAVILY loaded. A red run here is not evidence of a\n'
    printf '   regression: 32 backend files + 26 e2e specs failed on an UNCHANGED tree\n'
    printf '   at load ~237, and the same tree was green at load 17.\n'
    printf '   Re-run when quiet BEFORE blaming a diff or naming a commit.\n'
  fi
  # Name the actual competitor rather than leaving "heavily loaded" as a vague
  # excuse. MEASURED 2026-08-10: four concurrent backend fleets (two from a peer
  # worktree, two of my own orphaned jobs) drove this 10-core box to load 144.
  bash "$ROOT/scripts/preflight-suite.sh" 2>/dev/null || true
}
# The claim preflight-suite.sh took for this pid (above) is RELEASED however this gate
# ends — pass, fail, or Ctrl-C/TERM. MEASURED: bash already runs the EXIT trap
# when TERM kills this script (removing the TERM line below leaves the self-test
# green), so the INT/TERM lines are explicit belt-and-braces, not load-bearing.
# ── Background lanes (ADR 0863 D6) ────────────────────────────────────────────
# A lane that mostly WAITS, or uses one core, runs beside a CPU-heavy lane
# instead of in front of it. `bg_lane_start <name> <fn>` runs <fn> in the
# background with its output in a temp log; `bg_lane_join <name>` waits, replays
# the log whole (so the gate log reads as if it ran in line) and fails the gate
# with the lane's exit code. Every live lane is killed with its whole subtree on
# any exit, so a red or interrupted gate never leaves a suite running behind it.
# OPENWOP_CI_SERIAL_LANES=1 runs each lane in line at its start point instead.
# Plain variables, not arrays: macOS ships bash 3.2.
# shellcheck source=lib/gate-ports.sh
. "$ROOT/scripts/lib/gate-ports.sh"
BG_LANES=""   # space-separated name:pid:log
TG_TMP_DIRS=() # every Tracegate run dir this gate made; bg_lanes_kill removes what is left on ANY exit
bg_lane_start() { # bg_lane_start <name> <fn>
  local name="$1" fn="$2" log
  if [ "${OPENWOP_CI_SERIAL_LANES:-0}" = 1 ]; then "$fn"; return; fi
  log="$(mktemp "${TMPDIR:-/tmp}/owp-ci-lane-$name.XXXXXX")"
  [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ] || printf 'ci run artifact (background-%s): %s\n' "$name" "$log"
  # The lane times itself (ADR 0880 step 4): once Tracegate shrinks the vitest
  # lanes, a background lane can become the critical path, and the join line
  # below says which one and by how much.
  # An EXIT trap, never `"$fn" || rc=$?`: a `||` would switch off `set -e` inside
  # the lane, and a lane that failed mid-way would then report green.
  ( _s=$(date +%s); stage_lane_enter "$name"; trap '_rc=$?; stage_close "$_rc"; stage_row lane-total "'"$name"'" "$(( _s - CI_T0 ))" "$(( $(date +%s) - _s ))" "$_rc"; echo "  (background lane '"$name"' ran $(( $(date +%s) - _s ))s)"' EXIT; "$fn" ) > "$log" 2>&1 < /dev/null &
  BG_LANES="$BG_LANES $name:$!:$log"
  echo "  running in the background: $name (pid $!, log $log)"
}
bg_lane_join() { # bg_lane_join <name>
  local e pid log rc=0 rest=""
  for e in $BG_LANES; do
    if [ "${e%%:*}" = "$1" ]; then pid="${e#*:}"; log="${pid#*:}"; pid="${pid%%:*}"
    else rest="$rest $e"; fi
  done
  [ -n "${pid:-}" ] || return 0   # serial mode: it already ran in line
  local t0; t0=$(date +%s)
  wait "$pid" || rc=$?
  BG_LANES="$rest"
  cat "$log"
  if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -f "$log"; fi
  stage_row join "$1" "$(( t0 - CI_T0 ))" "$(( $(date +%s) - t0 ))" "$rc"
  echo "  (the gate waited $(( $(date +%s) - t0 ))s for background lane $1 at this join)"
  [ "$rc" -eq 0 ] || { echo "background lane '$1' FAILED (exit $rc)"; exit "$rc"; }
}
bg_lanes_live() { # print the names of background lanes still running
  local e pid out=""
  for e in $BG_LANES; do pid="${e#*:}"; pid="${pid%%:*}"; kill -0 "$pid" 2>/dev/null && out="$out ${e%%:*}"; done
  echo "${out# }"
}
bg_lanes_kill() {
  local e pid
  for e in $BG_LANES; do
    pid="${e#*:}"; gate_kill_tree "${pid%%:*}"
    if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -f "${pid#*:}"; fi
  done
  BG_LANES=""
  # Only now, with the background ingest stopped: a red or interrupted gate never
  # reaches tg_ingest's own rm, and each Tracegate run dir it left was up to 1.3 GB.
  if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then
    for e in ${TG_TMP_DIRS[@]+"${TG_TMP_DIRS[@]}"}; do
      # gate_kill_tree does not wait: a dying child may still write once, so try twice.
      rm -rf "$e" 2>/dev/null || { sleep 1; rm -rf "$e" || true; }
    done
  fi
  TG_TMP_DIRS=()
}
trap 'rc=$?; statics_summary; stage_close "$rc"; stage_row run-total gate 0 "$(( $(date +%s) - CI_T0 ))" "$rc"; if command -v gate_verdict_record >/dev/null 2>&1; then gate_verdict_record "$rc" "$ROOT" || true; fi; bg_lanes_kill; bash "$ROOT/scripts/preflight-suite.sh" --release >/dev/null 2>&1; [ "$rc" -ne 0 ] && ci_load_note; exit $rc' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# (The contention wait ran at the top of this script — see there.)

# Fail early with a clear message if deps aren't installed. We don't auto-install
# — that's the dev's choice.
#
# CORRECTED 2026-09-04: this comment used to read "(CI runs `npm ci`; locally you
# install once)", and that parenthetical was the hole. NOTHING runs `npm ci`. The
# hosted GitHub Actions workflow is deliberately disabled (CLAUDE.md), so
# `npm run ci` IS the merge gate — and every check below it runs against whatever
# `node_modules` the developer already had.
#
# The guards in this loop ask "is the INSTALLED TREE current with the lockfile?".
# None of them asks "is the COMMITTED LOCKFILE installable at all?". Those are
# different questions, and a lockfile can fail the second while passing the
# first, because a tree installed while the lockfile was still good keeps
# satisfying both the mtime and the content-hash guard afterwards.
#
# Not hypothetical. #3634 (v2 charter P4-A) committed a backend lockfile whose
# three top-level `@emnapi/*` entries were absent — the transitive deps of
# `@napi-rs/wasm-runtime` (`optional: true, dev: true`). `npm ci` then refuses
# with EUSAGE `Missing: @emnapi/core@1.11.3 from lock file`. Per the P4-A author
# the lockfile was produced by `npm install --legacy-peer-deps` (needed to get
# past npm's resolver on vitest 4's optional peers), which left entries a strict
# `npm ci` requires; the npm>=11.5 optionalDependency pruning that CLAUDE.md
# documents for `npm audit fix` is a sibling of the same class, and this gate
# catches both because it checks the OUTCOME, not the cause.
#
# It merged green and survived two more commits, because the only machine that
# runs `npm ci` on this repo is the Docker builder (`npm ci --include=dev`) —
# i.e. the ~8-minute Cloud Build. The defect was reachable ONLY at deploy time,
# and that is where both a deploy attempt and this gate's author found it, twice,
# independently, within twenty minutes of each other (#3636).
#
# `npm ci --dry-run` answers the second question in well under a second without
# writing anything, and it is the resolution `npm ci` actually performs rather
# than a re-implementation of it. MEASURED both directions before wiring it in:
# exit 1 in 0.69s on the broken lockfile, exit 0 in 0.80s on the repaired one,
# and exit 0 on frontend/react (never affected — checked, not assumed). A gate
# proven able to BOTH fail and pass, per this repo's rule that a check which
# cannot fail is not a check.
for d in backend/typescript frontend/react; do
  if [ ! -d "$ROOT/$d/node_modules" ]; then
    echo "error: $d/node_modules missing — run 'npm ci' there first (never 'npm install': it re-resolves and rewrites the committed lockfile — CLAUDE.md)." >&2
    exit 1
  fi
  # STALE deps guard: a pull that changes package-lock.json without a reinstall
  # makes hundreds of suites fail on one missing import (e.g. the gifenc
  # incident, 2026-07-21: 542 suites red from one uninstalled dep). npm keeps
  # node_modules/.package-lock.json current on install, so an older mtime than
  # the repo lockfile means the tree predates the lockfile.
  if [ "$ROOT/$d/package-lock.json" -nt "$ROOT/$d/node_modules/.package-lock.json" ]; then
    # ...but mtime is a PROXY for "the contents changed", and it is wrong often
    # enough to matter: `git checkout -- package-lock.json`, a rebase, or a
    # branch switch rewrites the file with byte-identical content and a fresh
    # mtime. The guard then demands a reinstall that changes nothing, and the
    # reinstall itself rewrites the lockfile with cosmetic key reordering — so
    # the "fix" dirties the tree. (Cost four full CI cycles in one session,
    # 2026-07-26.) Same shape as the defect class we keep fixing in the app: a
    # signal standing in for a fact it does not actually establish.
    #
    # So confirm against CONTENT before failing. The stamp is written below
    # after a clean pass; if the current lockfile hashes to the same value, this
    # tree already ran green against these exact deps and the mtime moved for an
    # unrelated reason. A real dependency change never matches, and an absent
    # stamp (first run, or `npm install` since) falls through to the failure —
    # the guard is only ever weakened by evidence, never by default.
    lock_sha="$(shasum -a 256 "$ROOT/$d/package-lock.json" | cut -d' ' -f1)"
    stamp="$ROOT/$d/node_modules/.openwop-ci-lock-sha"
    if [ "$(cat "$stamp" 2>/dev/null)" != "$lock_sha" ]; then
      echo "error: $d/node_modules is STALE (package-lock.json is newer) — run 'npm ci' in $d (never 'npm install': it rewrites the committed lockfile — CLAUDE.md, #2680)." >&2
      exit 1
    fi
    echo "note: $d lockfile mtime moved but content is unchanged since the last green run — continuing." >&2
  fi
  # INSTALLABILITY gate (rationale in the block comment above). Asks the one
  # question the guards above cannot: could a CLEAN machine install this
  # committed lockfile? That is what the Docker builder and every fresh clone
  # do, so a red here is a broken build that simply has not happened yet.
  lockcheck_log="$(mktemp "${TMPDIR:-/tmp}/openwop-ci-lockcheck.XXXXXX")"
  if ! ( cd "$ROOT/$d" && npm ci --dry-run --no-audit --no-fund ) >"$lockcheck_log" 2>&1; then
    echo "error: $d/package-lock.json is NOT INSTALLABLE — 'npm ci' would fail on a clean" >&2
    echo "       machine. This is exactly what the Docker builder runs, so this is a" >&2
    echo "       broken Cloud Build caught before the 8-minute build instead of during it." >&2
    sed -n '1,12p' "$lockcheck_log" >&2
    echo "       Repair with the PINNED npm — never your local one if it is >= 11.5 (it" >&2
    echo "       prunes optionalDependency transitives; CLAUDE.md):" >&2
    echo "         ( cd $d && npx -y npm@10.9.8 install --package-lock-only --no-audit --no-fund )" >&2
    echo "       Then diff the lockfile's added/removed counts before committing, and" >&2
    echo "       re-run backend/typescript/test/kms-backend-preflight.test.ts (the tripwire" >&2
    echo "       for the pruning variant of this class)." >&2
    rm -f "$lockcheck_log"
    exit 1
  fi
  rm -f "$lockcheck_log"

  shasum -a 256 "$ROOT/$d/package-lock.json" | cut -d' ' -f1 > "$ROOT/$d/node_modules/.openwop-ci-lock-sha"
done

# >>> adopter check (ADR 1210 D2; scripts/test-adopter-check.sh extracts this block)
# A white-label fork's own gate, scripts/adopter-check.sh, which upstream never
# ships. Run first among the checks (it is meant to take seconds) and in quick
# mode too, so a train is never green on a tree its fork's pre-push refuses.
# Absent: printed as skipped, never silently green. Contract: scripts/lib/adopter-check.sh.
step "adopter check: the fork's own scripts/adopter-check.sh (ADR 1210 D2)"
# shellcheck source=lib/adopter-check.sh
. "$ROOT/scripts/lib/adopter-check.sh"
adopter_check "$ROOT" gate
# <<< adopter check

# >>> static checks (ADR 1228: scripts/lib/docs-lane-static.sh runs exactly this block for the docs lane)
step "vendored schemas: load-bearing drift guard"
sc node "$ROOT/scripts/check-vendored-schemas.mjs"

# ADR 0550 (H48) — the vendored fixture tree and the pinned conformance package
# are two independent inputs to one behaviour: the HOST loads only
# conformance-fixtures/ (and advertises the ids), the SUITE reads only its own
# package copy. They drifted silently for months — 7 files missing at the pin —
# and H47 caught it only because it happened to touch two of them by hand.
step "vendored fixtures: parity with the pinned conformance suite (ADR 0550 / H48)"
sc node "$ROOT/scripts/check-vendored-fixtures.mjs"

step "ADR numbering: every 'ADR NNNN' resolves, and resolves UNIQUELY (CRMGAP-17)"
sc node "$ROOT/scripts/check-adr-refs.mjs"

# v1 retirement is ATOMIC and gated on the EOS clock (2026-12-04, ADR 0642), so
# this canNOT demand zero — `versioning.md` §1.1 requires a 1.x preferredVersion
# while protocolVersions[] carries one. What IS enforceable today is that the
# migration surface does not GROW: every new /v1/ call site is one more thing to
# move on cutover day, and the SPA already carries 630 of them.
step "chain packs: manifests satisfy the v2 schema; event names are a protocol event or a registered vendor org (ADR 0683)"
sc node "$ROOT/scripts/check-pack-event-names.mjs"

step "v1 reliance: the migration surface does not grow (ADR 0642)"
sc node "$ROOT/scripts/check-v1-reliance.mjs"

# ADR 0548's program roll-up is DERIVED from its children's Status lines. The
# hand-kept version trailed six program merges before anyone noticed, and no
# gate could say so — the only test citing 0548 pins wire negative space, not
# the roll-up. Now a child ADR moving reds here until the umbrella is re-read.
step "docs: ADR 0548 program roll-up matches its children"
sc node "$ROOT/scripts/adr-rollup.mjs" --check

# ADR 0556 P0 — the STATIC half of the cardinality lint. An unbounded metric
# label (tenant/run/user id, a resolved URL path) turns a metric into a
# per-entity time series and takes the collector down. That failure is
# operational, arrives late, and NO unit test asserting "the counter went up"
# can see it — so it is a gate, not a review item. The runtime half
# (`guardAttributes`) covers labels whose NAME is computed at the call site.
step "metric labels: no unbounded dimension in METRIC_CATALOG (ADR 0556 P0)"
sc node "$ROOT/scripts/check-metric-labels.mjs"

# replay.md requirement 4 — every pack-manifest node must declare a role from
# the closed taxonomy, and the derived floor snapshot must be current. A missing
# or typo'd role fails the BUILD rather than defaulting to safe: `"side_effect"`
# would otherwise drop a node out of protection silently, which is exactly how
# `core.storage.blob-put` (ADR 0563) and the ten `core.openwop.http.*` senders
# (the ADR 0533 correction) each shipped a replay that re-fired a real effect.
step "side-effect floor: manifest roles declared + snapshot current (replay.md req 4)"
sc node "$ROOT/scripts/gen-side-effect-floor.mjs" --check

# openwop#1763 `cors-preflight-admits` — the preflight allow-list's spec half is
# GENERATED from the pinned OpenAPI (both majors); a stale snapshot fails here.
step "cors preflight: allow-list spec half matches the pinned OpenAPI"
sc node "$ROOT/scripts/gen-cors-request-headers.mjs" --check

# ADR 0572 P2 — the served-set ratchet. Per the steward's ruling (#999), a typeId
# is discharged only by SERVING the source run's recorded outcome; a guarded-seam
# THROW is a backstop, so a throw-only host is "safe and non-conformant".
#
# A RATCHET, not a hard failure: ~214 floor typeIds are undischarged, and a gate
# that reds on all of them is one nobody can land through — which gets it
# disabled, which is worse than not having it.
#
# It PRINTS THE BUCKET COUNTS ON EVERY RUN, pass or fail. An exemption list rots
# by growing; a ratchet rots by NOT SHRINKING — 214, 213, 212, stall, green
# forever. Every could-not-fail gate this program found failed loudly once
# someone looked; a stalled ratchet never looks wrong. So the burn-down has to be
# legible in the log even when nothing is red.
#
# ADOPTER BUNDLES HAVE NO STEWARD LANE. `build-whitelabel-zip.sh` strips
# `docs/steward/`, `docs/research/`, `.agents/`, `.github/` and
# `backend/typescript/test/steward/` from the bundle, so a gate that READS one
# of those paths cannot run there. Measured on kicktodo.com's checkout
# 2026-09-11, red on an unchanged tree: "no served-set baseline" here and
# ENOENT `docs/steward` in check-steward-probes below. The steward TESTS were
# already stripped one layer down (the ratchet test refuses any test outside the
# strip list); these two GATES were missed, so every adopter's `npm run ci` was
# structurally red and the adopter substituted the individual lanes — dropping
# the +365-day sweep without noticing. `docs/steward/` is the lane marker:
# absent means a bundle, and the step SAYS it was skipped. Never silently green:
# a skipped ratchet prints itself, exactly as a passing one prints its counts.
# Detection lives in scripts/lib/steward-lane.sh with a co-marker (.github/), so a
# moved docs/steward/ in the FULL repo fails the run instead of skipping both gates.
# shellcheck source=lib/steward-lane.sh
. "$ROOT/scripts/lib/steward-lane.sh"
STEWARD_LANE_MODE="$(steward_lane "$ROOT")" || { echo "ci: steward-lane detection refused (see above)" >&2; exit 1; }
STEWARD_LANE=1
[ "$STEWARD_LANE_MODE" = take ] || STEWARD_LANE=0
if [ "$STEWARD_LANE" = 1 ]; then
  step "served-set ratchet: undischarged floor may only shrink (ADR 0572 P2)"
  sc node "$ROOT/scripts/gen-served-set.mjs" --check
else
  step "served-set ratchet: SKIPPED — docs/steward/ absent (adopter bundle; the steward lane is stripped by build-whitelabel-zip.sh)"
fi

# Deliberately BEFORE the two `--check` generators below, because it guards
# THEM. Both are invoked here as `"$ROOT/scripts/..."`, and `$ROOT` comes from
# `BASH_SOURCE` — which keeps the symlinked spelling. So when their entry guard
# was hand-rolled, running the gate from a worktree under `/tmp` made both of
# them exit 0 having checked NOTHING (#3070 class). A gate that cannot fail is
# worse than no gate; this one fails first.
step "entry guards: no hand-rolled import.meta.url/argv[1] comparison (zero gate)"
sc node "$ROOT/scripts/check-entry-guard.mjs"

# H98 — the root Dockerfile moved to `npm ci` in #2680/#2696 and the OTHER build
# configs did not, for months, because nothing looked. `npm install` on npm >= 11.5
# prunes an optionalDependency's transitive deps (Azure KMS goes
# present-but-unloadable). This gate carries a REQUIRED-paths floor so a glob that
# stops matching fails loudly instead of printing a clean scan of nothing.
step 'build configs: `npm ci`, never `npm install` (zero gate)'
sc node "$ROOT/scripts/check-build-installs.mjs"

step "feature-dependency map: docs/FEATURE-DEPENDENCIES.md is current (ADR 0446)"
sc node "$ROOT/scripts/gen-feature-deps.mjs" --check

step "content-rules tables: every pack's generated copy matches the host table (ADR 0946 D3)"
sc node "$ROOT/scripts/gen-content-rules.mjs" --check

# ADR 0555 P0 — `steward` trust is attested by a COMMITTED digest per vendored
# pack, never by "it was in the packs dir" (which two env vars can redefine).
# The runtime policy fails CLOSED, so a stale manifest is not a lint nit: every
# drifted pack stops dispatching. This step is the tripwire that keeps the
# manifest and the vendored bytes from parting company.
step "steward manifest: packs/.steward-manifest.json matches the vendored packs (ADR 0555 P0)"
sc node "$ROOT/scripts/gen-steward-manifest.mjs" --check

# The bundle strips .claude/ and .agents/ with the steward lane; the rule for
# when this skips lives in scripts/lib/steward-lane.sh (skill_mirror_lane).
if [ "$(skill_mirror_lane "$ROOT" "$STEWARD_LANE_MODE")" = take ]; then
  step "agent-skill mirror: .agents/skills matches .claude/skills"
  sc node "$ROOT/scripts/check-agent-skill-mirror.mjs"
else
  step "agent-skill mirror: SKIPPED — .claude/skills and .agents/skills absent (adopter bundle; stripped by build-whitelabel-zip.sh)"
fi

step "root docs: only adopter deliverables at the repo root (steward reports live in docs/steward/)"
sc node "$ROOT/scripts/check-root-docs.mjs"
step "default page drift: the ADR 0027 default home page exists TWICE and must agree"
sc node "$ROOT/scripts/check-default-page-drift.mjs"
step "pinned visual baselines: every visual spec has -pinned baselines, every -darwin twin was rendered beside its -pinned image (ADR 1210 D1, ADR 0863 D9)"
sc node "$ROOT/scripts/check-pinned-baselines.mjs"
step "e2e locators: brittle locators (CSS class, nth, XPath, clicked raw text) may only shrink (no-growth ratchet)"
# A functional spec that finds its element by class, position or copy goes red on an
# intended restyle, reorder or copy edit. The specs stay in the gate; this keeps them from
# getting MORE brittle. Its behaviour test and the touched-route selector's are pure node
# over temp fixtures (~1 s), so they run here, where the quick check runs them too.
sc node "$ROOT/scripts/check-e2e-locators.mjs"
sc node --test "$ROOT/scripts/test-check-e2e-locators.mjs" "$ROOT/scripts/test-select-e2e-specs.mjs"
# Its behaviour, and the lane finder's (find, start, one-line refusal): stub docker, no browser.
sc bash "$ROOT/scripts/test-pinned-visual-lane.sh"

step "test admission: a NEW test file names the break only it catches (grandfather list may only shrink)"
# The suite grew by 572 test files in 25 days while 1 was deleted (measured 2026-12-18).
# A new CASE in an existing file needs nothing; a new FILE needs a `unique-kill:` line.
# The script skips only in an adopter bundle (both steward markers absent) and FAILS
# when the list is missing from the full repo, so deleting the list cannot disarm it.
node "$ROOT/scripts/check-test-admission.mjs"
node --test "$ROOT/scripts/test-check-test-admission.mjs"

step "chain packs: content changed ⇒ version bumped (the registry copy WINS — ADR 0370)"
sc node "$ROOT/scripts/check-pack-version-bump.mjs"
# ADR 0525 — a pack's schema `$id` must name that pack's CURRENT version. Ported
# from openwop-registry, where the same check had lived only as an inline CI
# heredoc and could not be run locally; running it HERE, where node packs are
# authored, found 122 drifts the registry would only have seen at publish time.
sc node "$ROOT/scripts/check-pack-schema-ids.mjs"
# ADR 0525 — a steward data-probe must be able to MATCH what it claims to
# measure. A wrong predicate returns 0 rows, and 0 rows is what most of these
# declare "healthy" — so a broken probe reads as a passing one.
if [ "$STEWARD_LANE" = 1 ]; then
  sc node "$ROOT/scripts/check-steward-probes.mjs"
else
  echo "check-steward-probes: SKIPPED — docs/steward/ absent (adopter bundle)"
fi
# <<< static checks

# ADR 1230 D3 — the gate's own tooling self-tests (this in-line block and the
# `selftests` background lane below) run only when gate tooling changed, plus a
# daily backstop; see scripts/lib/selftests-lane.sh. OPENWOP_CI_SELFTESTS=always
# runs them in every gate, as before.
# shellcheck source=lib/selftests-lane.sh
. "$ROOT/scripts/lib/selftests-lane.sh"
selftests_decide "$ROOT" "$QUICK"
if [ "$SELFTESTS_RUN" != 1 ]; then
  skip "gate tooling self-tests (in-line + background lane): $SELFTESTS_WHY (ADR 1230 D3; OPENWOP_CI_SELFTESTS=always runs them)"
else
step "gate tooling self-tests: RUN — $SELFTESTS_WHY (ADR 1230 D3)"
step "gate tooling: the gate's own port/process helpers (GATE-5)"
# Cheap and early on purpose. Four defects shipped in this tooling — including a
# guard that would have refused its own server, and a ratchet that read "tsc could
# not run" as an improvement — and every one passed `bash -n` and review. They were
# found only by running the failure case, so those probes are assertions now.
bash "$ROOT/scripts/test-gate-tooling.sh"
node --test "$ROOT/scripts/test-ci-e2e-evidence.mjs"
node --test "$ROOT/scripts/test-stage-times.mjs"
node --test "$ROOT/scripts/test-stage-verdicts.mjs"
node --test "$ROOT/scripts/test-gate-verdict.mjs"
node --test "$ROOT/scripts/test-stage-times-share.mjs"

step "heavy slot: one heavy step at a time machine-wide (ADR 1166 D2)"
# The slot is what keeps per-PR checks from swapping the machine into false
# reds. A slot that does not serialise, or that silently runs after giving up,
# is worse than none — so the arbitration itself is asserted, not trusted.
bash "$ROOT/scripts/test-heavy.sh"
step "node pin: the gate runs the Node major .nvmrc names, whatever PATH starts with"
bash "$ROOT/scripts/test-pin-node.sh"
step "adopter check slot: present-green passes, present-red fails the gate and the push, absent prints skipped (ADR 1210 D2)"
bash "$ROOT/scripts/test-adopter-check.sh"

step "release pass: a mechanism, not a convention, at any hour (ADR 1166 P4)"
# It runs at any hour (the night window is retired; old window settings are
# ignored), picks PRs smallest-first, runs nothing on a dry-run, and refuses to
# deploy without the user's approval file.
bash "$ROOT/scripts/test-night-run.sh"
step "drain: no train while bare main is red on the quick checks; one bus note per red sha"
# Stub npm/gh/gcloud/heavy and HOME: never the real bus, slot or ~/.config/openwop.
bash "$ROOT/scripts/test-drain-main-health.sh"
step "heartbeat: gates the oldest smash hold on a free tick, never a manual hold, no retry of a red at the same main (ADR 1210 D3)"
# Temp repos, temp OPENWOP_CFG_DIR, stub heavy/bus/smash-gate: never the real slot or ~/.config/openwop.
bash "$ROOT/scripts/test-heartbeat-smash-gate.sh"
step "heartbeat: a smash hold keeps deploys held until a green gate covers every smash-merged commit, then releases them"
# Temp origin + clone, temp OPENWOP_CFG_DIR, stub bus/slot/curl: never the real bus or ~/.config/openwop.
bash "$ROOT/scripts/test-heartbeat-smash-hold.sh"
step "drain: a risky PR trains only with local/review success on its exact head; drain.pause stops new trains"
# Real risk-rules.mjs on a throwaway origin/main; stub gh/npm/gcloud/heavy and HOME.
bash "$ROOT/scripts/test-drain-review.sh"
step "packs:prune: removes dangling links, reports stale registry chain packs (parks only with --park-stale), --check changes nothing"
# Never run against ~/.openwop-packs: the test points OPENWOP_PACK_DIR at a temp dir.
bash "$ROOT/scripts/test-prune-dangling-packs.sh"

step "firebase identity: a service-account key is used for the frontend half (ADR 1166 D11)"
# firebase-tools prefers a signed-in user over ADC and refuses `--account <sa>`.
# Both are asserted because the failure lands BETWEEN the deploy halves.
bash "$ROOT/scripts/test-firebase-identity.sh"

step "custom-domain edge script: plan/apply/verify against a stub gcloud (ADR 0906 P3)"
# Pure shell, no network: the real gcloud is never reached. `apply` creates billable
# resources, so its confirmation guard and idempotence are asserted here, not trusted.
bash "$ROOT/scripts/test-custom-domain-edge.sh" </dev/null
fi # ADR 1230 D3: end of the in-line gate tooling self-tests

step "deploy gates + contention detector: started in the BACKGROUND, joined after backend vitest (ADR 0863 D6)"
# The deploy-gate suite: pure shell + fixture repos + a local stub, needing no build.
# These two scripts are the last thing between a stale worktree and production;
# an untested guard is a guard nobody should trust. The suite is written around
# failure modes that HAVE happened (deploying a worktree behind origin/main) or
# would silently defeat the guard if they regressed (an unstamped deploy reading
# as a pass; a broken backend locking the operator out of the fix).
#
# ADR 0863 D6 — why these run beside the backend lane instead of before it.
# MEASURED on the 2026-10-08 gate log: they were 148 s of a 3,128 s gate, run
# serially, and they are mostly WAITING — test-preflight-suite.sh is ~50 arms of
# fixed 2–4 s polls (190 s wall for 56 s CPU at load 66), test-deploy-gates.sh
# 101 s wall for 65 s CPU. Spread over a 30-minute vitest lane that CPU is noise,
# and the wall time disappears. They need no build and touch only their own temp
# fixtures, dynamically picked ports and fake worktrees (the preflight harness
# already tolerates a real suite running beside it — it asserts on SETS, and
# skips its one clear-path arm when it cannot be observed). The cost is latency:
# a red here is reported after backend vitest rather than before it. Their
# output is replayed whole at the join, so the log reads as it did serially.
# OPENWOP_CI_SERIAL_LANES=1 restores the old in-line order for every such lane.
run_selftests() {
  set -e
  echo "▶ deploy gates: preflight + verify actually refuse (ADR 0518 / ADR 0530)"
  bash "$ROOT/scripts/test-deploy-gates.sh"
  bash "$ROOT/scripts/test-verify-deploy-shell.sh"
  node --test --test-concurrency=1 "$ROOT/scripts/test-owned-deploy.mjs"
  echo
  echo "▶ RLS live trigger: an RLS diff needs a pg-live run in the review lane (ADR 1235 B2)"
  node --test "$ROOT/scripts/test-rls-live-trigger.mjs"
  echo
  echo "▶ pipeline watchdog: a stuck heavy slot is named, a healthy one is quiet (ADR 1253 D6)"
  node --test "$ROOT/scripts/test-pipeline-watchdog.mjs"
  echo
  echo "▶ healthy deploys: the canary rolls back by name, the migration guard holds what it must (ADR 1169 F5/F6; all fakes)"
  node --test --test-concurrency=1 "$ROOT/scripts/test-healthy-deploys.mjs"
  echo
  echo "▶ deploy smoke + auto-rollback: a BLANK release is caught and undone by name (fake gcloud/Hosting/browser)"
  bash "$ROOT/scripts/test-deploy-smoke.sh"
  echo
  echo "▶ guard: the contention detector actually fires (preflight-suite)"
  bash "$ROOT/scripts/test-preflight-suite.sh"
  echo
  echo "▶ guard: --check-gate-age reads a gate's age from its claim, and fails closed (R1, ADR 0863)"
  bash "$ROOT/scripts/test-preflight-gate-age.sh"
  echo
  echo "▶ machine-wide train markers: another repo's train holds --wait-foreign and the daemon (2026-10-26)"
  bash "$ROOT/scripts/test-ci-claims.sh"
  echo
  echo "▶ Tracegate: the predictor reuses only what it may, and runs what it must (ADR 0880)"
  node "$ROOT/scripts/test-tracegate.mjs"
  node --test --test-concurrency=1 "$ROOT/scripts/test-tracegate-report.mjs"
  bash "$ROOT/scripts/test-tracegate-package-shadow.sh"
  bash "$ROOT/scripts/test-tracegate-daemon-portability.sh"
  bash "$ROOT/scripts/test-tracegate-daemon-plist.sh"
  bash "$ROOT/scripts/test-tracegate-daemon-linux.sh"
  echo
  echo "▶ the next train's composition: one rule for the drain and the speculative prover (ADR 1237 P4)"
  bash "$ROOT/scripts/test-train-compose.sh"
  echo
  echo "▶ payload ratchet: a subset run never judges an admission stale (ADR 0702 × ADR 0880)"
  node --test "$ROOT/scripts/test-audit-event-payloads.mjs"
  echo
  echo "▶ machine preflight + tooling-lane rule: fail fast on an unfit Mac; self-tests run when tooling changed (ADR 1230)"
  bash "$ROOT/scripts/test-preflight-machine.sh"
  bash "$ROOT/scripts/test-selftests-lane.sh"
  echo
  echo "▶ e2e ledger: required and advisory results are reported separately (ADR 0509)"
  node --test "$ROOT/scripts/test-e2e-ledger-report.mjs"
  echo
  echo "▶ remote evidence: request, SSH identity and full gate artifacts must agree (ADR 0863 D9)"
  node --test "$ROOT/scripts/test-remote-gate-result.mjs" "$ROOT/scripts/test-remote-gate-ssh.mjs" "$ROOT/scripts/test-remote-gate-source.mjs" "$ROOT/scripts/test-remote-gate-frame.mjs" "$ROOT/scripts/test-remote-gate-job.mjs" "$ROOT/scripts/test-remote-gate-accept.mjs" "$ROOT/scripts/test-remote-gate-status.mjs" "$ROOT/scripts/test-remote-gate-publish.mjs"
  node --test --test-concurrency=1 "$ROOT/scripts/test-remote-gate-cancel.mjs"
  node --test --test-concurrency=1 "$ROOT/scripts/test-remote-gate-control.mjs"
  node --test --test-concurrency=1 "$ROOT/scripts/test-remote-gate-supervisor.mjs"
  node --test --test-concurrency=1 "$ROOT/scripts/test-remote-gate-e2e.mjs"
  node --test "$ROOT/scripts/test-remote-gate-gcp.mjs" "$ROOT/scripts/test-remote-gate-budget-stop.mjs"
  node --test --test-concurrency=1 "$ROOT/scripts/test-remote-gate-static.mjs"
  echo
  echo "▶ cost sentinel: a tagged warm revision, an idle burner or unlisted capacity is a FAIL (ADR 1234)"
  node --test "$ROOT/scripts/test-cost-sentinel.mjs"
  echo
  echo "▶ adaptive width: shadow changes nothing, a broken tool narrows nothing (ADR 0971)"
  node --test --test-concurrency=1 "$ROOT/scripts/test-ci-width.mjs"
  echo
  echo "▶ serial lane: load-sensitive files leave the parallel run, run on one worker, and a red one fails the gate"
  bash "$ROOT/scripts/test-serial-lane.sh"
  echo "▶ keep-going statics: every static failure is reported in one run, and the gate stops before the suites (ADR 1252 D1)"
  bash "$ROOT/scripts/test-ci-statics-keep-going.sh"
  bash "$ROOT/scripts/test-ci-suites-keep-going.sh"
  echo "▶ train version hook: sibling PRs that claim one pack version land under different ones (ADR 1252 D3)"
  node --test "$ROOT/scripts/test-train-allocate-versions.mjs"
  echo "▶ quarantine: joins on N flakes in the window, leaves on M clean full-load runs, never makes a critical file non-blocking (ADR 1231)"
  node "$ROOT/scripts/lib/quarantine-selftest.mjs"
  echo
  echo "▶ broker observe: vendored bytes match, never blocks, never double-registers (ADR 0974)"
  node --test --test-concurrency=1 "$ROOT/scripts/test-broker-observe.mjs"
  echo
  echo "▶ merge-train: a red train bisects itself and lands the green PRs (ADR 0880 P0)"
  bash "$ROOT/scripts/test-merge-train-bisect.sh"
  echo
  echo "▶ merge-train: the train allocates pack versions; what lands is still the gated tree (ADR 1199)"
  bash "$ROOT/scripts/test-merge-train-allocate.sh"
  echo
  echo "▶ merge-train: builds on and lands into origin/HEAD (Book AI's bookai/main), never a hardcoded origin/main"
  bash "$ROOT/scripts/test-merge-train-base.sh"
  echo
  echo "▶ train-ready: the daemon records pre-gate verdicts, the selector reads them honestly (fake gh, offline)"
  bash "$ROOT/scripts/test-train-ready.sh"
  echo
  echo "▶ merge-train: a flaky red lands as GREEN-WITH-FLAKY, critical and wrong-value reds never do; adaptive batches, one-sided bisect, delta re-gate (ADR 1229)"
  bash "$ROOT/scripts/test-merge-train-flaky.sh"
  echo
  echo "▶ prebuilt image outputs: packed on the host, verified in the image (ADR 1253 D4)"
  node --test "$ROOT/scripts/test-prebuilt-image.mjs"
  echo "▶ train blame: which PR a red train points at, advisory (ADR 1253 D3)"
  node --test "$ROOT/scripts/test-train-blame.mjs"
  echo "▶ release state: merged, live, cleaned — read-only (ADR 1253 D6)"
  node --test "$ROOT/scripts/test-release-state.mjs"
  echo
  echo "▶ docs lane: a docs-only PR merges on a small exact gate; a train skips its re-gate only for docs no test can see (ADR 1228)"
  bash "$ROOT/scripts/test-docs-lane.sh"
  echo
  echo "▶ white-label zip: the docs-lane tsv names only files the zip ships (KickTodo #192)"
  bash "$ROOT/scripts/test-whitelabel-docs-lane-tsv.sh"
  echo
  echo "▶ release bus: advisory, never blocks, never changes a train's exit (ADR 0991; fake gcloud, offline)"
  bash "$ROOT/scripts/test-release-bus.sh"
  node --test "$ROOT/scripts/lib/release-bus-listen.test.mjs"  # D10 listener: addresses, fromSelf, cursor, rotation
  echo
  echo "▶ gcloud storage: no worker pool, and a timed-out call leaves no process behind (fake gcloud, offline)"
  bash "$ROOT/scripts/test-gcloud-storage-orphans.sh"
  echo
  echo "▶ visual lane: re-baseline pushes plainly, edits one comment, labels; nightly drift is one bus note (fake gh, offline)"
  bash "$ROOT/scripts/test-visual-lane.sh"
  echo
  echo "▶ batch branches: quick-checked merges, one gate at close, a red close bisects and reverts (ADR 0976)"
  bash "$ROOT/scripts/test-batch.sh"
  echo
  echo "▶ integrator: ready PRs by status, footprint sub-batches, fix requests, the off switch (ADR 1169 F2a/F3/F7)"
  bash "$ROOT/scripts/test-batch-auto.sh"
  echo
  echo "▶ release-tooling sync: clean merge, a conflict holds its users, no broken reference, idempotent (fake gh, offline)"
  bash "$ROOT/scripts/test-sync-release-tooling.sh"
  echo
  echo "▶ review lane: a risky PR passes only with a sabotage witness per area, on its exact head (ADR 1169 F4; fake gh, offline)"
  node --test --test-concurrency=1 "$ROOT/scripts/test-review-lane.mjs"
  echo
  echo "▶ proofline kit lane: it sits before every vitest lane, a red or hung kit stops the gate, an empty one is red (ADR 1237 P5)"
  bash "$ROOT/scripts/test-proofline-kit-lane.sh"
  echo "▶ proofline A/B: report mode runs off the gate (daemon nightly), on/unknown stay in the gate and enforce (ADR 1237 P2)"
  bash "$ROOT/scripts/test-proofline-ab-offgate.sh"
  echo
  echo "▶ /qualify-live runner: outcomes stay honest and keys rotate (loopback fake host, no key, no spend)"
  # build-whitelabel-zip.sh strips .claude/ (steward meta) but ships this script, so a white-label tree has no skill to test.
  if [ -f "$ROOT/.claude/skills/qualify-live/qualify.test.mjs" ]; then
    node --test "$ROOT/.claude/skills/qualify-live/qualify.test.mjs"
  else
    echo "qualify-live selftest skipped: .claude/ not in this tree (white-label bundle)"
  fi
}
# ADR 0976: quick mode skips the gate's own tooling tests; the batch's closing gate runs them.
[ "$QUICK" = 1 ] || [ "$SELFTESTS_RUN" != 1 ] || bg_lane_start selftests run_selftests

step "frontend: lint + build + unit-test types — BACKGROUND, joined before backend vitest (ADR 0863 D7)"
# ADR 0863 D7 — the backend preamble below (typecheck, distributions, esbuild
# build, the shutdown and e2e-wiring probes) is ~2 minutes of mostly ONE busy
# core. These three frontend steps (~125–170 s: two single-threaded tsc passes,
# eslint, a vite build) need nothing it produces: the default distribution
# writes no file (gen-distribution.mjs `prebuild` is a no-op for it, and
# vite.config.ts derives the registry in memory). So they use the idle cores
# now instead of running after backend vitest. They are joined BEFORE backend
# vitest, not after it: a frontend lint or type error still fails the gate in
# its first minutes, and backend vitest — which keeps all 7 workers busy — never
# shares the box with them.
# The three also run beside EACH OTHER. MEASURED one after another: 181 s here,
# while the preamble finished at +98 s, so backend vitest waited ~100 s for them.
# None writes what another reads (no tsc pass is incremental; lint writes
# nothing), so the lane takes roughly the build's ~80 s.
run_frontend_static() ( # a subshell: the serial fallback must not leave ci.sh in frontend/react
  local dir envd hostonly rc=0 n p p1 p2 p3
  dir="$(mktemp -d "${TMPDIR:-/tmp}/owp-ci-fe-static.XXXXXX")"
  # Issue #5006: in an adopter bundle the budgeted build reads only a copy of
  # `.env.production.example`, so the adopter's brand strings cannot red the
  # host's entry ceiling (ADR 0874 D4, amended 2026-10-22). The full repo: empty,
  # its own `.env.production`, unchanged.
  envd="$(budget_env_dir "$ROOT" "$STEWARD_LANE_MODE")" || return 1
  trap 'rm -rf "$dir" ${envd:+"$envd"}' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  cd "$ROOT/frontend/react" || return 1
  fe_static_one() { # fe_static_one <log> <title> <npm args...>
    local log="$1" title="$2"; shift 2
    { echo "▶ frontend: $title"; npm "$@"; } > "$log" 2>&1 < /dev/null
  }
  fe_static_wait() { # retain every lane's failure and log, in either schedule
    local n="$1" p="$2"
    if wait "$p"; then :; else rc=$?; echo "frontend static step $n FAILED (exit $rc)" >> "$dir/$n"; fi
  }
  fe_static_one "$dir/1" "lint (eslint, zero warnings)" run lint -- --max-warnings=0 & p1=$!
  # Serial mode must bound the work inside this lane too: both tsc processes
  # otherwise overlap with eslint even when the outer lane runs in line.
  if [ "${OPENWOP_CI_SERIAL_LANES:-0}" = 1 ]; then fe_static_wait 1 "$p1"; fi
  if [ -n "$envd" ]; then
    # ADR 1031 × ADR 0874 D4 — and on HOST CODE ONLY: the adopter's own
    # src/adopter/features/ are left out of this build (frontend/react/scripts/
    # hostOnlyBuild.mjs), so they cannot red the host ceiling either. A named
    # distribution is a shipped build and keeps them; its deploy budgets it.
    hostonly=""
    if [ "${OPENWOP_DISTRIBUTION:-default}" = default ]; then hostonly=1; fi
    echo "frontend build: adopter bundle — budgeting the default build on .env.production.example, not this tree's .env.production (#5006)${hostonly:+, host code only (src/adopter/ left out)}"
    OPENWOP_BUDGET_HOST_ONLY="$hostonly" OPENWOP_VITE_ENV_DIR="$envd" fe_static_one "$dir/2" "build (tsc + token/CSS checks + vite + bundle budget; host-only env${hostonly:+ + code})" run build & p2=$!
  else
    fe_static_one "$dir/2" "build (tsc + token/CSS checks + vite + bundle budget)" run build & p2=$!
  fi
  if [ "${OPENWOP_CI_SERIAL_LANES:-0}" = 1 ]; then fe_static_wait 2 "$p2"; fi
  fe_static_one "$dir/3" "unit-test types (shrink-only ratchet — tests are excluded from the build's tsc)" run check:test-types & p3=$!
  if [ "${OPENWOP_CI_SERIAL_LANES:-0}" = 1 ]; then fe_static_wait 3 "$p3"; fi
  for n in 1 2 3; do
    eval "p=\$p$n"
    if [ "${OPENWOP_CI_SERIAL_LANES:-0}" != 1 ]; then fe_static_wait "$n" "$p"; fi
    cat "$dir/$n"; echo
  done
  rm -rf "$dir"
  return "$rc"
)
bg_lane_start frontend-static run_frontend_static

step "backend: typecheck (tsc --noEmit)"
# ADR 0550 P0 — THE BUILD BELOW DOES NOT TYPECHECK. `npm run build` is an
# esbuild bundle, and esbuild strips types without checking them, so a genuine
# type error compiled clean and reached main. A `typecheck` script existed in
# backend/package.json the whole time and nothing called it.
#
# The GitHub job was named "Backend (esbuild + tsc build + vitest)" — a name
# asserting a check that was never run. Naming a gate is not running it.
#
# Placed BEFORE the build: a type error should cost seconds, not a full bundle.
sc_in "$ROOT/backend/typescript" npm run typecheck

step "proofline kit: start-up manifest + whole-app rules, before any vitest lane (ADR 1237)"
# One boot of the app writes the host manifest (stores, routes, DSAR erasers and
# exporters, org-delete hooks, features, pack pins, settings, host slots); the kit
# then checks the whole-app rules over it in milliseconds: every store declared,
# every eraser exported, org delete covers every org-keyed store, the schemaless
# ceiling, purge-hook declarations. A red here stops the gate in seconds instead
# of 15 minutes into backend vitest. The original tests still run in vitest until
# the kit has agreed with them for two weeks of gates (ADR 1237 P5). Adopter
# trees (no docs/steward/) run it in ADR 1217 D4 adopter mode. The lane bounds the
# boot (OPENWOP_PROOFLINE_KIT_TIMEOUT_S, default 300: a hang is a red, not a stall)
# and refuses a pass that emitted no manifest or checked nothing.
if [ "$STEWARD_LANE" = 1 ]; then sc bash "$ROOT/scripts/proofline-kit-lane.sh"; else sc bash "$ROOT/scripts/proofline-kit-lane.sh" --adopter; fi

step "distributions: catalog + manifest validity, and composition"
# Until now the distribution gates were in NO gate at all. `ci:distribution`
# exists in package.json and is NAMED in three source comments as the thing that
# runs `--check` — but nothing invokes it: not this script, not the (disabled)
# GitHub workflow, not any hook. Same shape as `test:conformance` below, which
# was also unrun while its harness header claimed CI gated on it.
#
# So every catalog invariant — including the bundle-name-collision check that
# would have caught `distributions/kicktodo.json` selecting the wrong bundle —
# could only ever fire when a human typed the command. Naming a gate is not
# running it.
#
# Both are pure node over a few files: ~1s, no build, so they run in the fast
# lane and fail before anything expensive starts. `npm run ci:distribution`
# additionally builds a slim distribution end-to-end; that stays opt-in on cost.
sc_in "$ROOT" node scripts/gen-distribution.mjs --check
sc_in "$ROOT" node scripts/check-distribution-composition.mjs
# ADR 0630 layer 1: a `features/<id>` module imported outside the registry is
# reachable no matter what a manifest excludes — the two checks above validate
# the manifest and the registry FILTER; this one validates the module GRAPH the
# filter is applied to. Static, ~1s, and it fails HERE rather than in an
# adopter's terminal after they built a distribution that "excluded" a feature
# whose public page still shipped in their entry chunk (#3627).
sc_in "$ROOT" node scripts/check-feature-import-boundary.mjs

step "backend: build (esbuild bundle)"
( cd "$ROOT/backend/typescript" && npm run build )

step "shutdown: the backend EXITS on SIGTERM (SHUTDOWN-1)"
# Needs the backend build above. Only observable in a REAL process — the handler
# lives inside `main()`, which runs only as the entry point, so no test that
# imports the module can ever see this. It shipped un-noticed for exactly that
# reason, and leaked a backend on every e2e-routes run.
bash "$ROOT/scripts/test-shutdown.sh"

step "e2e-routes wiring: ONE Vite, handed to Playwright (GATE-6)"
# Placed right after the backend build, which it needs — so the build is warm and
# this costs ~7s, not the minute I predicted when I filed GATE-6 and assumed it
# would have to live in `ci:full`. That measurement is the whole reason it runs
# HERE: `e2e-routes.sh` regressions were invisible to the default gate, which is
# exactly how a guard that refused its own server reached main. Stub Playwright,
# no browser.
bash "$ROOT/scripts/test-e2e-routes-wiring.sh"
# e2e-touched.sh must keep EVERY selected spec (its last line has no newline; a
# one-spec selection used to fail under bash 3.2). Runs its real SPECS line; <1 s.
bash "$ROOT/scripts/test-e2e-touched-specs.sh"
# The /update-cli gap measure: non-vacuous, counts composed CLI paths, refuses a
# missing CLI checkout (reads source only; ~1 s).
bash "$ROOT/scripts/test-cli-route-coverage.sh"

step "frontend: lint + build + unit-test types — background result (ADR 0863 D7)"
bg_lane_join frontend-static
# ADR 1252 D1 — the last static check has run: stop before the suites if any failed.
statics_verdict

# ── ADR 0976 — quick mode stops here ────────────────────────────────────────
# Everything above is static: checks, typechecks, lint and builds. Nothing below
# this line has run, and nothing has been recorded (no e2e ledger row, no
# Tracegate footprint, no full-run marker), so a quick pass can never be read
# later as a gated commit.
if [ "$QUICK" = 1 ]; then
  # One cheap steward test does run here: an ADR left "Proposed" after its
  # implementing commit used to be caught only by the full gate, and reds trains
  # repeatedly (release manager, 2026-12-02). It reads docs/adr and `git log` and
  # imports no src module, so it needs no build; alone it takes seconds. It is
  # in the steward lane, which an adopter bundle strips.
  if [ "$STEWARD_LANE" = 1 ]; then
    step "quick: ADR status not stale (test/steward/adr-status-not-stale.test.ts, alone)"
    ( cd "$ROOT/backend/typescript" && OPENWOP_VITEST_NO_WAIT=1 npm run test -- test/steward/adr-status-not-stale.test.ts )
  else
    skip "quick: ADR status check (docs/steward/ absent — adopter bundle; the steward lane is stripped)"
  fi
  # The browser specs this diff can affect, and only those (scripts/select-e2e-specs.mjs).
  # Never the only gate: the full gate below runs every functional spec.
  step "frontend: e2e — only the specs this diff's routes reach (quick; the full gate runs them all)"
  bash "$ROOT/scripts/e2e-touched.sh"
  printf '\n\033[1;32m✓ quick checks green\033[0m in %ss — statics, typechecks, lint and builds.\n' "$(( $(date +%s) - CI_T0 ))"
  printf '\033[33m  This is NOT the gate: no unit suite ran (only the ADR-status steward test), and at most the touched e2e specs. A batch branch is gated once, at close (scripts/batch.sh close).\033[0m\n'
  exit 0
fi

# ── ADR 0880 — Tracegate: run only the test files a change can affect ────────
# Every recorded run deposits per-file FOOTPRINTS (functions executed, modules
# loaded, repo files read) in a ledger shared by every worktree. A file whose
# footprint is untouched since its last green run can reuse that verdict.
#   shadow   (until a lane clears the entry bar) run EVERYTHING; print what could
#            have been reused, and log any file predicted reusable that FAILED.
#   enforce  run only the files that need it, plus a random 5% AUDIT of reuses.
#            An audited file that fails is a MISS and suspends enforcement for
#            that lane for 14 days, by itself.
# OPENWOP_TRACEGATE=off|shadow|enforce|auto (default auto; per lane:
# OPENWOP_TRACEGATE_BACKEND / _FRONTEND). `node scripts/tracegate.mjs status`
# shows the ledger and the entry bar. NOTHING here can turn a red lane green:
# if Tracegate itself fails, the lane runs whole and records nothing.
TG="$ROOT/scripts/tracegate.mjs"
# ADR 1233 D4 — the sharded backend lane hook (off unless OPENWOP_VITEST_SHARDS>=2 and OPENWOP_GATE_POOL=on).
[ ! -f "$ROOT/scripts/lib/vitest-shard-hook.sh" ] || . "$ROOT/scripts/lib/vitest-shard-hook.sh"
CI_HEAD_AT_START="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo none)"
TG_MISSES=() # filled by tg_end from the lane's report (tg_recheck_reds reads misses.txt itself)
tg_begin() { # tg_begin <lane> → TG_LANE TG_MODE TG_RUN TG_ARGS
  TG_LANE="$1"; TG_RUN=""; TG_ARGS=()
  TG_MODE="$(node "$TG" mode --lane "$1" 2>/dev/null || echo off)"
  [ "$TG_MODE" = off ] && return 0
  TG_RUN="$(mktemp -d "${TMPDIR:-/tmp}/owp-tracegate-$1.XXXXXX")"
  TG_TMP_DIRS+=("$TG_RUN")
  # ADR 0880: register the actual path before selection can fail or be interrupted.
  # A retained path may be partial; it is never a claim of terminal execution.
  [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ] || printf 'ci run artifact (tracegate-%s): %s\n' "$1" "$TG_RUN"
  # ADR 1237, the remote prover: on a CONSUMER machine, take the other machines'
  # proofs before the first selection, so a train sees verdicts proven elsewhere.
  # Once per gate. Fail-open: a role of local does nothing, and gcloud trouble prints
  # one line and imports nothing (tracegate-remote.mjs). It can only add footprints,
  # each judged by every rule a local one meets.
  if [ -z "${TG_REMOTE_IMPORTED:-}" ]; then
    TG_REMOTE_IMPORTED=1
    node "$TG" remote-import || printf '\033[33mtracegate: remote import failed — selecting on local verdicts only.\033[0m\n'
  fi
  if ! node "$TG" select --lane "$1" --run "$TG_RUN" --mode "$TG_MODE"; then
    printf '\033[33mtracegate: selection failed — running the whole %s lane, recording nothing.\033[0m\n' "$1"
    if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -rf "$TG_RUN"; fi
    TG_RUN=""; TG_MODE=off; return 0
  fi
  if [ "$TG_MODE" = enforce ]; then
    while IFS= read -r f; do [ -n "$f" ] && TG_ARGS+=("$f"); done < "$TG_RUN/selected.txt"
  fi
}
TG_RED_RUN="" # a red lane's predict/results/misses, kept for its Red Reader packet (ADR 0980 P1)
tg_end() { # tg_end [lane rc] — report now (cheap, prints in place); ingest in the BACKGROUND
  TG_ALL_FILES_PASSED=0
  [ -n "$TG_RUN" ] || return 0
  node "$TG" report --lane "$TG_LANE" --run "$TG_RUN" || echo "tracegate: report failed (ignored)"
  # Capture before background ingest removes the directory. Missing/malformed
  # coverage never promotes an enforce selection to a full observed lane.
  if node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(c.version===1 && c.allFilesPassed===true && Number.isSafeInteger(c.total) && c.total>0 && c.expected===c.total && c.observed===c.total ? 0 : 1)' "$TG_RUN/coverage.json" 2>/dev/null; then
    TG_ALL_FILES_PASSED=1
  fi
  # The background ingest deletes the run dir, so a RED lane's three small files
  # are copied aside first; tg_red_packet turns them into the packet and removes them.
  TG_RED_RUN=""
  if [ "${1:-0}" != 0 ]; then
    TG_RED_RUN="$(mktemp -d "${TMPDIR:-/tmp}/owp-tracegate-red-$TG_LANE.XXXXXX")"
    TG_TMP_DIRS+=("$TG_RED_RUN")
    [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ] || printf 'ci run artifact (tracegate-red-%s): %s\n' "$TG_LANE" "$TG_RED_RUN"
    for f in predict.json results.json misses.txt; do [ -f "$TG_RUN/$f" ] && cp "$TG_RUN/$f" "$TG_RED_RUN/"; done
  fi
  # Mapping and hashing thousands of footprints takes minutes (55 s for the
  # frontend's 999 files) and nothing downstream needs it, so it is joined at the
  # very end. It never fails the gate. If the gate goes red first, the EXIT trap
  # kills it and nothing is recorded — `report` above has already dropped the
  # footprints of any file that failed, which is the part that matters.
  TG_MISSES=()
  if [ -f "$TG_RUN/misses.txt" ]; then while IFS= read -r f; do [ -n "$f" ] && TG_MISSES+=("$f"); done < "$TG_RUN/misses.txt"; fi
  eval "TG_INGEST_RUN_${TG_LANE}=\"\$TG_RUN\""
  bg_lane_start "tracegate-$TG_LANE" "tg_ingest_$TG_LANE"
}
tg_ingest() { # tg_ingest <lane> <run dir> — attribute footprints only to an unmoved tree (H101)
  if tree_unchanged; then
    node "$TG" ingest --lane "$1" --run "$2" --expect-head "$CI_HEAD_AT_START" || echo "tracegate: ingest failed (ignored)"
  else
    echo "tracegate: the tree changed during this gate — no footprints recorded (H101)."
  fi
  # Ingest/coverage/MISS policy is unchanged; only owned temporary cleanup is optional.
  if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -rf "$2"; fi
  return 0
}
tg_ingest_backend() { tg_ingest backend "$TG_INGEST_RUN_backend"; }
tg_ingest_frontend() { tg_ingest frontend "$TG_INGEST_RUN_frontend"; }
# A MISS is a file predicted reusable that FAILED, and it suspends the lane for
# 14 days. A load flake used to count as one: slot 77 (2026-10-14) lost the
# frontend lane to "Failed to fetch dynamically imported module" at load 11.8 in
# a file that passed 3/3 alone at the same tree. So each miss is re-run ONCE,
# alone, at this tree. A footprint hole is a deterministic function of the tree,
# so it fails again and stays a MISS. One that passes is triaged a flake (the
# ledger says so). The gate stays RED either way: the file did fail here.
# 2026-12-01 (tracegate-ci 720b219): EVERY failing file is re-run alone, not only
# misses, so the red packet can class each one real | load |
# unexplained-pass-alone | unchecked, and merge-train.sh can ask whether
# bisecting can find a PR at all (`tracegate.mjs red verdict`). The machine is
# recorded first, as the lane failed. Bounded by the vendored red.recheck: 10
# ordinary files, 300 s each, 900 s in all; misses always run.
# TRACEGATE_RED_RECHECK=off re-runs misses only, as before. `tracegate.mjs red
# recheck` does the work; it prints the same PASSED/FAILS-alone lines as before.
tg_recheck_reds() { # tg_recheck_reds <lane> <lane dir> [VAR=value…] — after tg_end, lane red
  local ln="$1" dir="$2"; shift 2
  TG_MISSES=()
  [ -n "$TG_RED_RUN" ] || return 0
  env ${@+"$@"} node "$TG" red recheck --lane "$ln" --run "$TG_RED_RUN" --dir "$dir" || echo "tracegate: solo re-check failed (ignored; the lane is red either way)"
  return 0
}
# ADR 0980 P1 — every red lane leaves a Red Reader packet in the ledger: each
# failing file's text, its prediction, whether it was a MISS and how its recheck
# went, its history, and the change. An agent session reads it and may ESCALATE a
# miss the recheck called a flake (`node scripts/tracegate.mjs red …`). Never fails
# the gate, which is already red.
tg_red_packet() { # tg_red_packet <lane> — after tg_recheck_reds, lane red
  [ -n "$TG_RED_RUN" ] || return 0
  local rc_file=()
  [ -f "$TG_RED_RUN/rechecks.tsv" ] && rc_file=(--rechecks "$TG_RED_RUN/rechecks.tsv")
  node "$TG" red write --lane "$1" --run "$TG_RED_RUN" ${rc_file[@]+"${rc_file[@]}"} || echo "tracegate: red packet failed (ignored)"
  if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -rf "$TG_RED_RUN"; fi
  TG_RED_RUN=""
  return 0
}
# ADR 0971 — adaptive Vitest width. Before a lane, scripts/ci-width.mjs reads THIS
# machine (busy cores that are not the lane's, available memory, memory pressure,
# swap, a thermal limit) and says how many workers fit. OPENWOP_CI_ADAPTIVE=on
# (the default since P2) runs the lane at that width and records it with the
# lane's outcome and measured peak memory; `shadow` records it and runs the old
# width; `off` skips all of it. A failure in the tool leaves the width alone.
CW_SUG="-"; CW_APPLY="-"; CW_USED="-"; CW_WHY="-"; CW_PEAK=""; CW_T0=0; CW_ENV=()
cw_begin() { # cw_begin <lane> [VAR=value…] → CW_*; a VITEST_MAX_WORKERS=N among the args is the gate's own cap
  local lane="$1" cap="${VITEST_MAX_WORKERS:-}" a out; shift
  CW_SUG="-"; CW_APPLY="-"; CW_USED="-"; CW_WHY="-"; CW_PEAK=""; CW_T0=$(date +%s); CW_ENV=()
  [ "${OPENWOP_CI_ADAPTIVE:-on}" = off ] && return 0
  for a in "$@"; do case "$a" in VITEST_MAX_WORKERS=*) cap="${a#VITEST_MAX_WORKERS=}" ;; esac; done
  out="$(node "$ROOT/scripts/ci-width.mjs" decide --lane "$lane" ${cap:+--cap "$cap"} || echo '- - - -')"
  read -r CW_SUG CW_APPLY CW_USED CW_WHY <<< "$out"
  case "$CW_APPLY" in ''|*[!0-9]*|0) ;; *) CW_ENV=(VITEST_MAX_WORKERS="$CW_APPLY") ;; esac # only a real width
  [ "$CW_SUG" = "-" ] || CW_PEAK="$(mktemp "${TMPDIR:-/tmp}/owp-ci-width-peak.XXXXXX")"
}
cw_end() { # cw_end <lane> <rc> — record the decision beside what happened
  [ -n "$CW_PEAK" ] || return 0
  node "$ROOT/scripts/ci-width.mjs" record --lane "$1" --suggested "$CW_SUG" --used "$CW_USED" --rc "$2" \
    --secs "$(( $(date +%s) - CW_T0 ))" --peak-file "$CW_PEAK" --why "$CW_WHY" || true
  rm -f "$CW_PEAK"; CW_PEAK=""
}
cw_watch() { # inside a lane's subshell: measure that subshell's process tree (exits with it)
  [ -n "$CW_PEAK" ] || return 0
  node "$ROOT/scripts/ci-width.mjs" watch --parent --out "$CW_PEAK" </dev/null >/dev/null 2>&1 &
}
# Run a lane's vitest under Tracegate. bash 3.2 (macOS) + `set -u` rejects an
# empty "${arr[@]}", hence the ${arr[@]+…} form.
tg_vitest() { # tg_vitest <lane dir> [VAR=value…] — runs `npm run test` with the selection
  local dir="$1" rc=0; shift
  if [ "$TG_MODE" = enforce ] && [ "${#TG_ARGS[@]}" -eq 0 ]; then
    echo "tracegate: every $TG_LANE verdict is reusable at this tree — no file needs to run."
    return 0
  fi
  # ADR 1233 D4 — the sharded backend lane (a no-op returning 10 unless switched on).
  if [ "$TG_LANE" = backend ] && declare -F vitest_shard_lane >/dev/null; then vitest_shard_lane "$dir" "$@" || rc=$?; [ "$rc" -eq 10 ] || return "$rc"; rc=0; fi
  cw_begin "$TG_LANE" "$@"
  # The adaptive width goes LAST, so under `on` it wins over a cap among "$@".
  ( cd "$ROOT/$dir" && cw_watch && env "$@" ${CW_ENV[@]+"${CW_ENV[@]}"} OPENWOP_TRACEGATE_RECORD="$TG_RUN" npm run test -- ${TG_ARGS[@]+"${TG_ARGS[@]}"} ) || rc=$?
  cw_end "$TG_LANE" "$rc"
  return "$rc"
}

# >>> serial load-sensitive lane (scripts/test-serial-lane.sh extracts this block)
# MEASURED 2026-12-02 from the Tracegate red packets since 2026-11-28: four
# backend files failed trains under load and passed alone at the same tree
# (deploy-gates-harness alone: 13 of 30 packets). They are listed, each with its
# reason, in ONE file. The parallel run EXCLUDES them (OPENWOP_VITEST_EXCLUDE_LIST,
# read by backend/typescript/vitest.config.ts) and they run right after it in
# their own vitest with one worker and no file parallelism. Same gate, same
# Tracegate run dir (their results land in results-serial.json and are merged
# into results.json before `report`, so prediction, misses, ingest, the solo
# recheck and the red packet all see them), and a red one fails the gate.
# Under enforce, only the list files Tracegate selected run; otherwise all do.
BE_SERIAL_LIST="$ROOT/scripts/lib/load-sensitive-tests.txt"
# ADR 1231 P2 — the MACHINE-WRITTEN quarantine (scripts/lib/quarantine.mjs) adds
# to the hand list above, which is being retired: tier `serial` joins the serial
# lane; tier `nonblocking` runs in its own one-worker lane after it, whose red is
# reported loudly but does not fail the gate (a critical-area file is never in
# that tier). Both stay under Tracegate (same run dir, results merged). The gate
# writes the evidence itself (`tracegate.mjs report` / `red recheck`), so nothing
# here edits a list. OPENWOP_QUARANTINE=off → the hand list alone, as before.
BE_QUAR="$ROOT/scripts/lib/quarantine.mjs"

# ADR 1229 D1: a merge train's FLAKY re-gate adds the files it proved pass alone
# (same format, one path relative to backend/typescript per line). They leave
# the parallel run and run here, so they still run in this gate, and a red one
# still fails it. Every entry must exist, exactly as for the list above.
if [ -n "${OPENWOP_CI_EXTRA_SERIAL_LIST:-}" ]; then
  [ -r "$OPENWOP_CI_EXTRA_SERIAL_LIST" ] || { echo "serial lane: OPENWOP_CI_EXTRA_SERIAL_LIST ($OPENWOP_CI_EXTRA_SERIAL_LIST) is unreadable" >&2; exit 1; }
  BE_SERIAL_COMBINED="$(mktemp "${TMPDIR:-/tmp}/owp-serial-list.XXXXXX")"
  cat "$BE_SERIAL_LIST" "$OPENWOP_CI_EXTRA_SERIAL_LIST" > "$BE_SERIAL_COMBINED"
  echo "▶ serial lane: + $(grep -cv '^[[:space:]]*$' "$OPENWOP_CI_EXTRA_SERIAL_LIST") file(s) from a merge train's FLAKY re-gate (ADR 1229): $(tr '\n' ' ' < "$OPENWOP_CI_EXTRA_SERIAL_LIST")"
  BE_SERIAL_LIST="$BE_SERIAL_COMBINED"
  BE_SERIAL_SRC="scripts/lib/load-sensitive-tests.txt or the merge train's OPENWOP_CI_EXTRA_SERIAL_LIST ($OPENWOP_CI_EXTRA_SERIAL_LIST)"
fi
be_serial_entries() { sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$BE_SERIAL_LIST" | grep -v '^$' || true; }
be_quarantine_entries() { # be_quarantine_entries serial|nonblocking — lane-relative, existing files only; never fails
  [ -f "$BE_QUAR" ] || return 0
  node "$BE_QUAR" list --lane backend --tier "$1" 2>/dev/null || echo "quarantine: reading the $1 set failed — only the hand list applies to this gate" >&2
  return 0
}
be_split_selection() { # TG_MODE TG_ARGS → BE_PAR_ARGS BE_SER_ARGS BE_NB_ARGS BE_EXCLUDE_FILE (fails on a stale hand-list entry)
  local e a hit q; BE_PAR_ARGS=(); BE_SER_ARGS=(); BE_SER_ALL=(); BE_NB_ARGS=(); BE_NB_ALL=(); BE_EXCLUDE_FILE="$BE_SERIAL_LIST"
  [ -f "$BE_SERIAL_LIST" ] || { echo "serial lane: $BE_SERIAL_LIST is missing" >&2; return 1; }
  while IFS= read -r e; do
    [ -f "$ROOT/backend/typescript/$e" ] || { echo "serial lane: stale entry '$e' in ${BE_SERIAL_SRC:-scripts/lib/load-sensitive-tests.txt} (no such file under backend/typescript) — fix the list" >&2; return 1; }
    BE_SER_ALL+=("$e")
  done < <(be_serial_entries)
  q=0
  while IFS= read -r e; do
    [ -n "$e" ] || continue
    case " ${BE_SER_ALL[*]-} " in *" $e "*) continue ;; esac
    BE_SER_ALL+=("$e"); q=1; echo "quarantine: $e runs in the serial lane (machine-written, ADR 1231)"
  done < <(be_quarantine_entries serial)
  while IFS= read -r e; do
    [ -n "$e" ] || continue
    case " ${BE_SER_ALL[*]-} " in *" $e "*) continue ;; esac
    BE_NB_ALL+=("$e"); q=1; echo "quarantine: $e runs NON-BLOCKING (machine-written, ADR 1231)"
  done < <(be_quarantine_entries nonblocking)
  if [ "$q" = 1 ]; then # the parallel run excludes the hand list AND the quarantine
    BE_EXCLUDE_FILE="$(mktemp "${TMPDIR:-/tmp}/owp-vitest-exclude.XXXXXX")"
    for e in ${BE_SER_ALL[@]+"${BE_SER_ALL[@]}"} ${BE_NB_ALL[@]+"${BE_NB_ALL[@]}"}; do printf '%s\n' "$e"; done > "$BE_EXCLUDE_FILE"
  fi
  if [ "$TG_MODE" != enforce ]; then # whole lane: the parallel run takes no file args
    for e in ${BE_SER_ALL[@]+"${BE_SER_ALL[@]}"}; do BE_SER_ARGS+=("$ROOT/backend/typescript/$e"); done
    for e in ${BE_NB_ALL[@]+"${BE_NB_ALL[@]}"}; do BE_NB_ARGS+=("$ROOT/backend/typescript/$e"); done
    return 0
  fi
  for a in ${TG_ARGS[@]+"${TG_ARGS[@]}"}; do
    hit=0
    for e in ${BE_SER_ALL[@]+"${BE_SER_ALL[@]}"}; do case "$a" in */backend/typescript/"$e") hit=1 ;; esac; done
    for e in ${BE_NB_ALL[@]+"${BE_NB_ALL[@]}"}; do case "$a" in */backend/typescript/"$e") hit=2 ;; esac; done
    if [ "$hit" = 1 ]; then BE_SER_ARGS+=("$a"); elif [ "$hit" = 2 ]; then BE_NB_ARGS+=("$a"); else BE_PAR_ARGS+=("$a"); fi
  done
}
be_merge_serial_results() { # [results name] → results.json in the Tracegate run dir (default results-serial.json)
  local name="${1:-results-serial.json}"
  [ -n "$TG_RUN" ] && [ -f "$TG_RUN/$name" ] || return 0
  node -e '
    const fs = require("fs"); const [main, ser] = process.argv.slice(1);
    const b = JSON.parse(fs.readFileSync(ser, "utf8"));
    let a = null; try { a = JSON.parse(fs.readFileSync(main, "utf8")); } catch { /* parallel run wrote none */ }
    if (a) {
      a.testResults = [...(a.testResults ?? []), ...(b.testResults ?? [])];
      for (const k of Object.keys(b)) if (k.startsWith("num") && typeof b[k] === "number") a[k] = (a[k] ?? 0) + b[k];
      a.success = Boolean(a.success && b.success);
    }
    fs.writeFileSync(main, JSON.stringify(a ?? b));
  ' "$TG_RUN/results.json" "$TG_RUN/$name" && rm -f "$TG_RUN/$name" \
    || echo "tracegate: merging the $name results failed (ignored; the lane reads incomplete, its rc stands)"
}
be_vitest_lanes() { # be_vitest_lanes [VAR=value…] — parallel lane, then the serial one, then the non-blocking one; rc = first red of the first two
  local rc=0 src=0 nrc=0; local -a saved
  saved=(${TG_ARGS[@]+"${TG_ARGS[@]}"})
  be_split_selection || return 1
  TG_ARGS=(${BE_PAR_ARGS[@]+"${BE_PAR_ARGS[@]}"})
  if [ "$TG_MODE" = enforce ] && [ "${#BE_PAR_ARGS[@]}" -eq 0 ] && [ "$(( ${#BE_SER_ARGS[@]} + ${#BE_NB_ARGS[@]} ))" -gt 0 ]; then
    echo "tracegate: no parallel-lane backend file needs to run; the serial lane runs ${#BE_SER_ARGS[@]}, the non-blocking lane ${#BE_NB_ARGS[@]}."
  else
    tg_vitest backend/typescript OPENWOP_VITEST_EXCLUDE_LIST="$BE_EXCLUDE_FILE" "$@" || rc=$?
  fi
  TG_ARGS=(${saved[@]+"${saved[@]}"})
  step "backend: serial load-sensitive lane (scripts/lib/load-sensitive-tests.txt + the quarantine's serial tier — one worker, after the parallel run)"
  if [ "${#BE_SER_ARGS[@]}" -eq 0 ]; then
    echo "serial lane: Tracegate selected none of the load-sensitive files at this tree."
  else
    ( cd "$ROOT/backend/typescript" && env "$@" OPENWOP_TRACEGATE_RECORD="$TG_RUN" OPENWOP_TRACEGATE_RESULTS_NAME=results-serial.json \
        npm run test -- --maxWorkers=1 --no-file-parallelism "${BE_SER_ARGS[@]}" ) || src=$?
    be_merge_serial_results results-serial.json
    [ "$src" -eq 0 ] || echo "backend serial load-sensitive lane FAILED (exit $src) — these files ran alone on one worker, so this is not load"
  fi
  if [ "${#BE_NB_ARGS[@]}" -gt 0 ]; then
    step "backend: NON-BLOCKING quarantined lane (ADR 1231 — ${#BE_NB_ARGS[@]} file(s); a red is re-run alone: a flake is reported, a real failure fails the gate)"
    local nb_run="$TG_RUN"; [ -n "$nb_run" ] || nb_run="$(mktemp -d "${TMPDIR:-/tmp}/owp-nonblocking.XXXXXX")"
    ( cd "$ROOT/backend/typescript" && env "$@" OPENWOP_TRACEGATE_RECORD="$nb_run" OPENWOP_TRACEGATE_RESULTS_NAME=results-nonblocking.json \
        npm run test -- --maxWorkers=1 --no-file-parallelism "${BE_NB_ARGS[@]}" ) || nrc=$?
    if [ "$nrc" -ne 0 ]; then
      # The same solo re-check a red lane gets (review lane, 2026-12-03): each red
      # file re-runs ALONE. Only if every one passes alone is the red a flake the
      # gate may carry; a file that fails alone (or times out) fails this gate and
      # goes back to the blocking serial lane.
      local nb_files; nb_files="$(IFS=,; echo "${BE_NB_ARGS[*]}")"
      if ( cd "$ROOT" && env "$@" node "$BE_QUAR" nb-verdict --lane backend --results "$nb_run/results-nonblocking.json" --files "$nb_files" ); then
        printf '\033[33mbackend NON-BLOCKING quarantined lane RED (exit %s), and every red file PASSED alone: a flake, NOT failing the gate (ADR 1231). Fix it: `node scripts/lib/quarantine.mjs status`\033[0m\n' "$nrc"
        nrc=0
      else
        echo "backend NON-BLOCKING quarantined lane FAILED (exit $nrc) and a file failed ALONE — a real failure, so this gate fails (ADR 1231)"
      fi
    fi
    if [ -n "$TG_RUN" ]; then be_merge_serial_results results-nonblocking.json; else rm -rf "$nb_run"; fi
  fi
  # ADR 1237 P2 — the warm A/B excludes EXACTLY what this parallel run excluded
  # (the quarantine ledger is shared and may change before the warm pass).
  if [ -n "${PROOFLINE_AB_DIR:-}" ]; then cp "$BE_EXCLUDE_FILE" "$PROOFLINE_AB_DIR/exclude.txt"; fi
  [ "$BE_EXCLUDE_FILE" = "$BE_SERIAL_LIST" ] || rm -f "$BE_EXCLUDE_FILE"
  [ "$rc" -ne 0 ] || rc="$src"
  [ "$rc" -ne 0 ] || rc="$nrc"
  return "$rc"
}
# <<< serial load-sensitive lane

step "vendored runtime: CPython-WASI for the sandbox escape suite (WASI-GATE-1)"
# Without the asset the ADR 0146 escape suite (test/wasi-sandbox.test.ts) and the
# WASI arm of test/code-exec-agent-tool.test.ts SKIP, and until this step the gate
# never synced it, so the security gate ran only in the Docker build. The tests
# now fail instead of skipping when OPENWOP_REQUIRE_WASI=1 and the asset is
# missing, so a failed sync cannot turn back into a quiet skip.
bash "$ROOT/scripts/sync-pythonwasm.sh"
export OPENWOP_REQUIRE_WASI=1

# ADR 1192 grade PQ-6 — the analytics engine (`@duckdb/node-api`, an optional
# dependency) ships with the image, so the gate requires it too: without this, a
# missing binding made the real-engine Parquet suites skip green. A platform with
# no prebuilt binding opts out explicitly with OPENWOP_ANALYTICS_ENGINE_REQUIRED=0.
export OPENWOP_ANALYTICS_ENGINE_REQUIRED="${OPENWOP_ANALYTICS_ENGINE_REQUIRED:-1}"

step "backend: vitest (OPENWOP_SKIP_TESTCONTAINERS=1, as in CI)"
# ADR 0702 — the event-payload recorder rides ALONG with this run. The samples
# are free: this lane already exercises every emit path, and the recorder is one
# comparison per append, hoisted to module load and off unless the var is set.
# Building a second lane to produce the same events would have cost 20 minutes
# and measured slightly different code.
OPENWOP_PAYLOAD_AUDIT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/owp-payload-audit.XXXXXX")"
# ADR 0880 — under enforce, the payload recorder sees only the files that ran.
# A subset cannot invent a NEW violating type: what it can miss lives in code no
# selected file executes, i.e. unchanged code.
# CORRECTED 2026-10-14: this used to say a subset "cannot invent a red". It can,
# through the STALE check: a type sampled valid by a file that ran, whose only
# violating emitter was reused, reads as fixed. Slot 71 went red that way on
# `runOrchestrator.decided`. So under enforce the stale check is skipped
# (`--no-stale`, below) and a FULL run judges it: the gate runs the lane full
# when its last complete full run is > 24 h old (ADR 0880 D5 correction; the
# daemon nightly that was meant to do this had never completed).
tg_begin backend
BE_TG_MODE="$TG_MODE"
# ADR 1237 P2 — the warm pool, LANDED COLD (user decision B, 2026-12-09). Every gate
# lane runs cold, as before P2: vitest.config.ts defaults to cold, and only
# OPENWOP_VITEST_POOL=warm opts in. A FULL lane (Tracegate shadow, or off) records
# each file's verdict so the warm A/B below can compare, and that A/B is in REPORT
# mode: it logs P0s to <git-common-dir>/proofline/ab-diffs.tsv and never fails the
# gate. It goes back to enforce (OPENWOP_PROOFLINE_AB=on) once a FULL warm lane is
# clean; the leak classes are fixed one PR at a time until then.
# #6690 review: COLD is forced, not just defaulted, in EVERY recording lane (FULL and
# enforce; parallel, serial and non-blocking; and the red recheck, which inherits this
# environment), so a caller's exported OPENWOP_VITEST_POOL=warm cannot make a gate
# record warm footprints before warm recording is reviewed. Only the A/B's warm pass
# (proofline-ab-lane.sh) opts in, and it records no footprints.
# CORRECTED 2026-12-19 (user decision, reversing B): the gate's backend lanes run
# WARM. #7110 fixed every leak a full warm sweep found (3,165 files, shuffled file
# order); the same 300 files took 544 s cold and 190 s warm with identical verdicts.
# Warm recording was reviewed then: a warm file's footprint is a superset of everything
# its worker loaded, ran and read (tracegate-recorder.mjs `st.cum`, `cumBroken`). The
# pool is still forced by the gate, never taken from the caller, and the block below
# sets it. Only the IN-GATE A/B (OPENWOP_PROOFLINE_AB other than report) runs cold,
# because it compares a cold pass against a warm one; the daemon nightly's A/B stays
# cold-then-warm and is the standing guard. vitest.config.ts still defaults to cold,
# so a local `npm test` is unchanged.
# 2026-12-19 (ADR 1237 P2, OFF THE GATE): in REPORT mode (the default) the A/B
# decides nothing — its exit is forced to 0 below — yet it ran a second full backend
# suite inside every FULL gate (MEASURED: 3,039 s on 12-19 00:44Z). So in report mode
# it no longer runs here: the Tracegate daemon's nightly runs it, cold then warm, at
# origin/main, and logs to the same ab-diffs.tsv (scripts/tracegate-daemon.sh,
# proofline_ab_nightly). Every OTHER value keeps the in-gate pass exactly as before:
# `on` must still fail a gate on a P0, and an unknown value (a typo of `on`) is
# treated as `on`, never as report. `off` takes the old path, which prints "skipped".
# scripts/test-proofline-ab-offgate.sh extracts this block.
# >>> proofline A/B setup
BE_POOL=warm
BE_POOL_ENV=(OPENWOP_VITEST_POOL=warm)
PROOFLINE_AB_DIR=""
if [ "$BE_TG_MODE" != enforce ] && [ "${OPENWOP_PROOFLINE_AB:-report}" = report ]; then
  echo "proofline: FULL backend lane — the warm-pool A/B is in report mode and decides nothing, so it runs off the gate, in the Tracegate daemon's nightly (ADR 1237 P2; OPENWOP_PROOFLINE_AB=on runs and enforces it here)."
elif [ "$BE_TG_MODE" != enforce ]; then
  PROOFLINE_AB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/owp-proofline-ab.XXXXXX")"
  BE_POOL=cold
  BE_POOL_ENV=(OPENWOP_VITEST_POOL=cold OPENWOP_VITEST_VERDICTS="$PROOFLINE_AB_DIR/cold.jsonl")
  echo "proofline: FULL backend lane — running cold (one process per file), recording verdicts for the warm A/B (ADR 1237 P2)."
fi
# <<< proofline A/B setup
# The red recheck and every lane inherit this, so they run in the same pool.
export OPENWOP_VITEST_POOL="$BE_POOL"
. "$ROOT/scripts/lib/proofline-ab-lane.sh" # proofline_ab_lane
# The FULL lane's A/B (see below): the warm pass excludes what the cold PARALLEL
# run excluded (the serial and quarantine lanes).
proofline_ab_full_lane() { # [<cold rc>]
  [ -n "$PROOFLINE_AB_DIR" ] || return 0
  local rc=0 excl="$PROOFLINE_AB_DIR/exclude.txt" only=""
  step "backend: warm-pool verdict A/B — the full lane again, warm (ADR 1237 P2)"
  # The cold parallel run's own exclude list, copied by be_vitest_lanes: the warm
  # pass excludes the identical set by construction.
  if [ -f "$excl" ]; then
    # On a cold red, warm-run only the cold-failed files: a warm green hiding a
    # failure can only be one of them, and the gate is red whatever the A/B
    # says, so a full warm suite (~15 min) before the recheck buys nothing.
    if [ "${1:-0}" -ne 0 ]; then
      only="$PROOFLINE_AB_DIR/cold-failed.txt"
      node "$PROOFLINE_AB_MJS" --cold "$PROOFLINE_AB_DIR/cold.jsonl" --warm /dev/null --exclude-list "$excl" --list-cold-failed > "$only" || rc=$?
    fi
    [ "$rc" -ne 0 ] || proofline_ab_lane "$ROOT/backend/typescript" "$PROOFLINE_AB_DIR" "$excl" \
      "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/proofline/ab-diffs.tsv" "$CI_HEAD_AT_START" ${only:+"$only"} || rc=$?
  else
    echo "proofline A/B: the cold run left no exclude list ($PROOFLINE_AB_DIR/exclude.txt) — the warm pass cannot match it"; rc=1
  fi
  [ "$rc" -ne 0 ] || rm -rf "$PROOFLINE_AB_DIR"
  return "$rc"
}
be_rc=0
# The parallel run, then the serial load-sensitive lane (see be_vitest_lanes).
be_vitest_lanes OPENWOP_SKIP_TESTCONTAINERS=1 OPENWOP_PAYLOAD_AUDIT="$OPENWOP_PAYLOAD_AUDIT_DIR" ${BE_POOL_ENV[@]+"${BE_POOL_ENV[@]}"} || be_rc=$?
tg_end "$be_rc"
# ADR 1237 P2 — the warm-pool verdict A/B runs right after the cold FULL lane,
# red or green: a file red cold and green warm is the warm pool hiding a
# regression, and a cold red is exactly when that can happen. On a cold red the
# gate exits with the cold result (the A/B's P0 is still printed and logged).
# ADR 1252 D5 — a red backend suite used to end the gate here, so the frontend suite's
# reds stayed hidden until the next run: in batch 3's sixth gate, 16 backend load
# timeouts hid two real frontend reds. The frontend suite now runs anyway (whole, no
# Tracegate selection or recording: this gate is red whatever it says) and its result is
# printed beside the backend's. The exit code is still the backend's.
# OPENWOP_CI_SUITES_KEEP_GOING=0 restores stop-at-backend.
# >>> keep-going suites (ADR 1252 D5; scripts/test-ci-suites-keep-going.sh extracts this block)
frontend_after_backend_red() {
  [ "${OPENWOP_CI_SUITES_KEEP_GOING:-1}" = 0 ] && return 0
  step "frontend: vitest, run anyway after the backend suite failed (ADR 1252 D5; OPENWOP_CI_SUITES_KEEP_GOING=0 skips it)"
  local log rc=0
  log="$(mktemp "${TMPDIR:-/tmp}/owp-ci-fe-after-be-red.XXXXXX")"
  ( cd "$ROOT/frontend/react" && node node_modules/vitest/vitest.mjs run ) >"$log" 2>&1 || rc=$?
  # Colour codes come before FAIL on some machines; without them stripped the red has no name.
  sed $'s/\x1b\\[[0-9;]*m//g' "$log" | grep -E '^ *FAIL |Unhandled |Test Files|Tests  ' | sort -u | head -40 || true
  if [ "$rc" -eq 0 ]; then
    echo "frontend vitest (after the backend red): PASSED. Only the backend failures above need fixing. Log: $log"
  else
    echo "frontend vitest (after the backend red): FAILED (exit $rc). Fix these too before the next gate. Log: $log"
  fi
}
# <<< keep-going suites
[ "$be_rc" -eq 0 ] || { ! declare -F proofline_ab_full_lane >/dev/null || proofline_ab_full_lane "$be_rc" || true; tg_recheck_reds backend backend/typescript OPENWOP_SKIP_TESTCONTAINERS=1; tg_red_packet backend; frontend_after_backend_red; echo "backend vitest FAILED (exit $be_rc)"; exit "$be_rc"; }
ab_lane_rc=0; proofline_ab_full_lane || ab_lane_rc=$?
# Report mode (the default): nothing the warm A/B says, not even its own errors,
# fails the gate. It is measurement until warm is enforced again.
if [ "$ab_lane_rc" -ne 0 ] && [ "${OPENWOP_PROOFLINE_AB:-report}" = report ]; then
  echo "warm-pool verdict A/B exited $ab_lane_rc — report mode, the gate is not failed (ADR 1237 P2; OPENWOP_PROOFLINE_AB=on to enforce)"; ab_lane_rc=0
fi
[ "$ab_lane_rc" -eq 0 ] || { echo "warm-pool verdict A/B FAILED (exit $ab_lane_rc) — a P0 (ADR 1237 P2)"; exit "$ab_lane_rc"; }

step "deploy gates + contention detector: background result (ADR 0863 D6)"
bg_lane_join selftests
# ADR 1230 D3: both halves ran green in a full gate — the daily backstop resets.
if [ "$QUICK" != 1 ] && [ "$SELFTESTS_RUN" = 1 ]; then selftests_record "$ROOT"; fi

# ADR 0702 — do the persisted event payloads validate against the corpus `$def`
# the codemap names for each type?
#
# This axis had NO gate at all, and the gap is not theoretical: `output.chunk`
# and `interrupt.resolved` shipped payloads missing required keys through a
# major-2 conformance lane that was EXIT=0, 490 files, 0 red — twice in one day.
# `myndhyve-1` measured why on the corpus side: 31 of 355 scenarios apply Ajv,
# and those validate hand-written literals, which are correct by construction.
# The suite is strong on a wrong VALUE and blind to a missing REQUIRED KEY.
#
# Shrink-only by TYPE (not by count — the count moves with test ordering, and a
# gate that moves for unrelated reasons is one people re-baseline on reflex).
step "backend: event-payload conformance ratchet (ADR 0702)"
PA_ARGS=(--ratchet)
[ "$BE_TG_MODE" = enforce ] && PA_ARGS+=(--no-stale) # a subset cannot prove staleness (see the backend vitest step)
OPENWOP_PAYLOAD_AUDIT="$OPENWOP_PAYLOAD_AUDIT_DIR" node "$ROOT/scripts/audit-event-payloads.mjs" "${PA_ARGS[@]}" 2>&1 | tail -20
pa_rc="${PIPESTATUS[0]}"
# ADR 0730 / Phase F — `OPENWOP_PAYLOAD_AUDIT_KEEP=1` preserves the sample set
# instead of deleting it. The ratchet only needs a verdict, but the SAMPLES
# answer a question the verdict cannot: which corpus types this host never
# emitted, and therefore which green results are no evidence rather than weak
# evidence (ADR 0702 called those 75 types "the number I would watch").
# Re-deriving them costs a second full suite run; keeping them costs a temp dir.
# Default behaviour is unchanged — unset, the dir is still removed.
if [ -n "${OPENWOP_PAYLOAD_AUDIT_KEEP:-}" ]; then
  echo "payload-audit samples PRESERVED at $OPENWOP_PAYLOAD_AUDIT_DIR"
else
  rm -rf "$OPENWOP_PAYLOAD_AUDIT_DIR"
fi
# `| tail` MASKS the exit code — this repo has been bitten by that at least three
# times — so the status is captured from PIPESTATUS and re-raised explicitly.
[ "$pa_rc" -eq 0 ] || { echo "event-payload ratchet FAILED (exit $pa_rc)"; exit "$pa_rc"; }
# ADR 0880 — a FULL backend run whose stale check just passed is the backstop's
# evidence; without it the next gate runs the lane full again.
if [ "$BE_TG_MODE" = shadow ]; then node "$TG" full-done --lane backend || echo "tracegate: full-done failed (ignored)"; fi

# ADR 0812 P3c — the TARGET MAJOR 1 lane that used to run here is gone with
# major 1. It ran the full suite at major 1, where every `v2-*` scenario records
# `inapplicable` (#3644). The major-2 lane below is now the ONE conformance gate:
# it runs the same suite at major 2 and ratchets it BOTH ways against an explicit
# known-red list. An unlisted red fails, and so does a listed file that has gone
# green (a stale entry is a lie about the wire). `conformance/quarantine.json` is
# still honoured if an entry is ever re-added; see the real state with
#   ( cd backend/typescript && OPENWOP_CONFORMANCE_NO_QUARANTINE=1 npm run test:conformance )
step "backend: conformance at TARGET MAJOR 2 (ratchet — scripts/conformance-v2-known-red.txt) — BACKGROUND, joined before the date-bomb sweep (ADR 0863 D6)"
# ADR 0863 D6 — this lane runs `--no-file-parallelism`: one scenario file at a
# time against one in-process host, so it holds about ONE core for ~5 minutes
# (312 s on the 2026-10-08 gate). The frontend lane below is ~9 minutes of
# work that needs nothing from it, so it runs beside that lane. Its host picks
# its own port (conformance/port.js) and runs from src/ via tsx, so nothing the
# frontend lane builds or boots can reach it. It is joined BEFORE the date-bomb
# sweep, the one frontend step already known to red under load (see there).
run_conformance_m2() { cd "$ROOT" && bash scripts/check-conformance-major2.sh; }
bg_lane_start conformance-m2 run_conformance_m2

step "frontend: live-fetch allowlist (shrink-only — ADR 0661)"
node "$ROOT/scripts/check-live-fetch-allowlist.mjs"

step "guard: the live-fetch guard actually fires (ADR 0661)"
bash "$ROOT/scripts/test-live-fetch-guard.sh"

step "frontend: vitest"
# ADR 0661 phase 2 — WITNESS every allowlisted live fetch during the suite we are
# already running, so the stale-entry check below costs no extra run. The guard
# appends one line per allowed call; the checker aggregates after.
LIVE_FETCH_AUDIT="$(mktemp "${TMPDIR:-/tmp}/owp-live-fetch-audit.XXXXXX")"
tg_begin frontend
# ADR 1028 P1b — the tracegate-ci PACKAGE selects beside the fork, read-only, into its own
# ledger, and logs how the two selections compare. It never fails the gate (it always
# exits 0, and `|| true` covers a missing script) and is killed after 60 s
# (TRACEGATE_PACKAGE_TIMEOUT_S). scripts/test-tracegate-package-shadow.sh witnesses both.
[ -n "$TG_RUN" ] && { bash "$ROOT/scripts/tracegate-package.sh" shadow-compare frontend "$TG_RUN" || true; }
FE_TG_MODE="$TG_MODE"
FE_TG_ARGS=(${TG_ARGS[@]+"${TG_ARGS[@]}"}) # the date-bomb sweep re-runs this selection (ADR 0918)
fe_rc=0
# The frontend suite shares the machine with whatever background lane is still
# live here: conformance-m2 (~450 s, started just before this step) and the
# backend Tracegate ingest. Slot 77 (2026-10-14) went red three times on three
# DIFFERENT async UI tests (each 3/3 green alone), all with frontend vitest at
# full width beside conformance-m2. The same tree went green with
# OPENWOP_CI_SERIAL_LANES=1 at similar load. So while a background lane is live
# the suite runs narrower instead of losing the overlap altogether. The overlap
# is old (ADR 0863 D6); Tracegate made the backend lane short enough that it now
# lands on the frontend run's start.
FE_CAP=()
FE_BG_LIVE="$(bg_lanes_live)"
if [ -n "$FE_BG_LIVE" ]; then
  FE_CAP=(VITEST_MAX_WORKERS="${OPENWOP_CI_FE_WORKERS_BESIDE_BG:-4}")
  echo "frontend vitest: capped at ${OPENWOP_CI_FE_WORKERS_BESIDE_BG:-4} workers while background lane(s) run: $FE_BG_LIVE (OPENWOP_CI_FE_WORKERS_BESIDE_BG sets it; OPENWOP_CI_SERIAL_LANES=1 removes the overlap)"
fi
FE_T0=$(date +%s)
tg_vitest frontend/react OPENWOP_LIVE_FETCH_AUDIT="$LIVE_FETCH_AUDIT" ${FE_CAP[@]+"${FE_CAP[@]}"} || fe_rc=$?
FE_SECS=$(( $(date +%s) - FE_T0 ))
echo "  (frontend vitest ran ${FE_SECS}s${FE_BG_LIVE:+ with a worker cap, beside: $FE_BG_LIVE})"
tg_end "$fe_rc"
FE_ALL_FILES_PASSED="$TG_ALL_FILES_PASSED"
[ "$fe_rc" -eq 0 ] || { tg_recheck_reds frontend frontend/react; tg_red_packet frontend; echo "frontend vitest FAILED (exit $fe_rc)"; exit "$fe_rc"; }

step "frontend: live-fetch allowlist has no STALE entries (ADR 0661 phase 2)"
if [ "$FE_TG_MODE" = enforce ] && [ "$FE_ALL_FILES_PASSED" != 1 ]; then
  # A stale entry is provable only after every file actually passed. Enforce
  # can select all files too; its mode alone does not establish a subset.
  echo "↷ skipped: no complete passing frontend coverage was observed; the next explicit full lane checks stale entries (at least once every 24 h)."
else
  node "$ROOT/scripts/check-live-fetch-stale.mjs" "$LIVE_FETCH_AUDIT"
  # `full-done --lane frontend` is recorded AFTER the date-bomb sweep, not here
  # (ADR 0918): it licenses the next 24 h of gates to sweep only their selection,
  # so it must mean the WHOLE sweep passed too.
fi
rm -f "$LIVE_FETCH_AUDIT"

# ── E2E PROMOTION (ADR 0509 Phase 3) ──────────────────────────────────────────
#
# The lane used to run ONLY under an explicit OPENWOP_CI_E2E=1, i.e. `ci:full`.
# That made its value accidental: it caught two real defects on main (a WCAG AA
# contrast failure in a 15-call-site primitive; `/` never being audited at all)
# and neither was found by the gate — a human happened to run it. #2718 proved
# the other direction, breaking a browser test with nothing noticing.
#
# Phase 3 shipped this as "runs when the machine can, skips loudly otherwise" —
# honestly described at the time as "a gate for machines that can run it, not a
# guarantee". Phase 4 closed both halves of that gap: 4a auto-selects ports so
# contention can no longer cause a skip, and 4d (below) makes a missing Chromium
# FATAL rather than skippable. The only remaining way not to run it is to say so
# explicitly with OPENWOP_CI_E2E=0.
# ── PHASE 4a: PICK A FREE PORT INSTEAD OF SKIPPING ───────────────────────────
# "Port in use" was the skip cause that bit exactly when the repo was BUSIEST:
# two sessions running the gate concurrently meant the second one silently did
# not run the browser lane. Selecting a free port removes the cause entirely.
#
# This does NOT reintroduce the Phase 2.5 defect. That bug was ADOPTING an
# occupant — inheriting a server built from other code and reporting it green.
# Here we bind a port nobody holds, so there is no occupant to adopt. If two
# gates race for the same free port, the loser's backend never comes up and the
# readiness probe fails LOUDLY; refusing-to-adopt is still in force below.
#
# An explicit OPENWOP_CI_E2E_BACKEND_PORT is honoured verbatim and never
# auto-moved: if you named a port, you meant it, and silently using a different
# one would be its own dishonesty.
# Port + process helpers are SHARED with `e2e-routes.sh` (scripts/lib/gate-ports.sh)
# and tested by `scripts/test-gate-tooling.sh`. They used to be duplicated here and
# there, and both copies carried the same defect — a failed `lsof` read being
# indistinguishable from "nothing is listening", so an environment without a usable
# lsof believed every port was free and three protections became no-ops at once.
# Two copies is also two places for the next fix to miss.
# shellcheck source=lib/gate-ports.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/gate-ports.sh"
gate_require_lsof || exit 1
pick_free_port() { gate_pick_free_port "$@"; }
e2e_port_pinned=0
e2e_port_exhausted=0
if [ -n "${OPENWOP_CI_E2E_BACKEND_PORT:-}" ]; then
  E2E_PORT_BE="$OPENWOP_CI_E2E_BACKEND_PORT"; e2e_port_pinned=1
else
  # `pick_free_port` returns its START port with a non-zero status when it
  # exhausts the scan. Capture that: without it we would boot onto a BUSY port,
  # fail to bind, and then let the readiness probe be answered by the OCCUPANT —
  # resurrecting the exact adopt-a-different-build defect Phase 2.5 removed, in
  # the one edge case the pinned-port guard no longer covers.
  E2E_PORT_BE="$(pick_free_port 8080)" || e2e_port_exhausted=1
fi
if [ -n "${OPENWOP_E2E_PORT:-}" ]; then
  E2E_PORT_FE="$OPENWOP_E2E_PORT"
else
  E2E_PORT_FE="$(pick_free_port 5173 || true)"
fi
# NOT exported. `export` leaked this stage's chosen port into the NEXT one:
# `e2e-routes.sh` starts its own Vite on its own var, but Playwright reads
# OPENWOP_E2E_PORT — so it inherited 5174 from here and tried to start a SECOND
# Vite on the port this stage had not finished releasing. A peer hit exactly that
# on a quiet machine: collab failed, printed "advisory", and the next stage died
# on "5174 is already used". Passed per-invocation below instead.

e2e_explicit=0; [ "${OPENWOP_CI_E2E:-0}" = "1" ] && e2e_explicit=1
e2e_run=$e2e_explicit
e2e_blocked=""
# Browser presence = the Playwright cache exists where Playwright looks for it
# (scripts/lib/playwright-browsers.sh: PLAYWRIGHT_BROWSERS_PATH, else the macOS or
# Linux default). An earlier cut wrote `command -v npx && [ -d mac ] || [ -d linux ]`,
# which parses as `(npx && mac) || linux` — so the npx check applied on macOS and
# silently did not on Linux. Asymmetric and confusing in a merge gate; the cache dir
# IS the signal.
. "$ROOT/scripts/lib/playwright-browsers.sh"
if playwright_browsers_present; then
  e2e_have_browser=1
else
  e2e_have_browser=0
fi
# Chromium stays a SKIP, deliberately — Phase 4 does NOT auto-install it.
# Current practice puts browser installation in an explicit, cached CI setup step
# and keeps pre-commit/pre-push hooks lightweight. `npm run ci` IS the pre-push
# hook, so a ~150MB download triggered by `git push` would be the anti-pattern,
# not the fix — surprising, slow, and broken offline. The remedy for this skip is
# to make it impossible to ignore and trivial to clear, which is what the message
# and the ledger below do.
[ "$e2e_have_browser" = "0" ] && e2e_blocked="Chromium not installed — run: npx playwright install chromium"
# Only reachable when the port was PINNED by the caller; the auto path already
# selected a free one above.
if [ "$e2e_port_pinned" = "1" ] && gate_port_in_use "$E2E_PORT_BE"; then
  e2e_blocked="pinned port :$E2E_PORT_BE is in use — free it, or unset OPENWOP_CI_E2E_BACKEND_PORT to auto-select"
elif [ "$e2e_port_exhausted" = "1" ]; then
  e2e_blocked="no free backend port in 8080-8120 — free one, or pin OPENWOP_CI_E2E_BACKEND_PORT"
fi
# ── PHASE 4d: THE BROWSER LANE IS NOW MANDATORY BY DEFAULT ───────────────────
#
# Phase 3 let the auto path SKIP when Chromium was absent — "a gate for machines
# that can run it, not a guarantee". Phase 4a removed the other skip cause (port
# contention), so "Chromium not installed" was the only one left, and a silent
# skip on it means `npm run ci` can go green having never opened a browser.
#
# WHY THIS DOES NOT NEED THE LEDGER FIRST. The gate I wrote for this was "≥80% run
# rate across ~10 gate runs". That measured the wrong variable: with port
# contention gone, the run rate reduces to "does this developer have Chromium",
# which is directly observable and needs no sampling. `@playwright/test` is already
# a declared devDependency; the browser binaries are its binary half. And this file
# ALREADY hard-fails on a missing dev dependency (`node_modules`, above) with
# "we don't auto-install — that's the dev's choice". Same policy, same class.
#
# BUT NOT UNCONDITIONALLY — the white-label bundle is `git archive HEAD`
# (`scripts/build-whitelabel-zip.sh:72`), so ADOPTERS receive this script and the
# e2e specs. Hard-failing a fresh adopter clone on a browser they never asked for
# is a hostile first run, and `check-whitelabel-build.sh` exists precisely because
# that first run must work.
#
# So: MANDATORY BY DEFAULT, ESCAPABLE BY INTENT. `OPENWOP_CI_E2E=0` opts out and
# the error names it. A silent skip and an explicit opt-out are not the same
# thing — only the first was the defect this phase set out to remove.
e2e_optout=0; [ "${OPENWOP_CI_E2E:-}" = "0" ] && e2e_optout=1
if [ "$e2e_optout" = "1" ]; then
  e2e_run=0
  e2e_blocked="explicitly disabled via OPENWOP_CI_E2E=0"
elif [ "$e2e_explicit" = "0" ]; then
  e2e_run=1   # default: the browser lane runs, and a blocker below is FATAL
fi

if [ "$e2e_run" = "1" ]; then
  # ── PORT SAFETY (ADR 0509 Phase 2.5). Read before changing any of this. ──
  #
  # This block used to hard-code :8080 and end with
  #     lsof -iTCP:8080 -t | xargs kill -9
  # which is not "kill my backend" — it is "kill whatever owns the port". That was
  # tolerable while the lane was opt-in and run deliberately. It is NOT tolerable in
  # a merge gate: `npm run ci` is also the pre-push hook, several sessions share this
  # machine, and a developer's own dev backend normally holds :8080 — so promoting
  # this step would have made every gate run SIGKILL somebody's dev server.
  #
  # Worse, the readiness probe could not tell its own backend from a pre-existing
  # one: anything already listening on :8080 with the test seams answers login-201,
  # so the probe passed and the whole suite ran against A DIFFERENT BUILD. That is
  # the same defect `playwright.config.ts` already fixed one layer up by turning
  # `reuseExistingServer` off — "a green suite that never executed your code".
  #
  # Three rules now:
  #   1. Pick a FREE port (override with OPENWOP_CI_E2E_BACKEND_PORT).
  #   2. REFUSE to run if it is occupied, rather than adopting the occupant.
  #   3. Kill ONLY the PID we started. Never a port sweep.
  if [ -n "$e2e_blocked" ]; then
    # Only reachable on the EXPLICIT path — the auto path already set e2e_run=0.
    echo "error: cannot run the e2e lane — $e2e_blocked" >&2
    echo "  The browser lane is MANDATORY by default (ADR 0509 Phase 4): a gate that" >&2
    echo "  silently skips it can go green having never opened a browser." >&2
    echo "  Two ways forward:" >&2
    echo "    1. install it:  npx playwright install chromium" >&2
    echo "    2. opt out ON PURPOSE:  OPENWOP_CI_E2E=0 npm run ci" >&2
    echo "  Refusing to adopt an existing server: it would run the suite against a" >&2
    echo "  DIFFERENT build and report it green (the reason playwright.config.ts" >&2
    echo "  keeps reuseExistingServer off)." >&2
    exit 1
  fi
  step "frontend: e2e (Playwright — a11y/focus/smoke; boots the backend on :$E2E_PORT_BE)"
  # >>> pinned visual lane (ADR 1210 D1; scripts/test-pinned-visual-lane.sh extracts this block)
  # The visual specs compare against the -pinned baselines, rendered by the ONE pinned
  # browser (frontend/react/e2e/pinned-browser.json), on every machine and in every fork.
  # Find a running owci-pinned-* container or start the documented one
  # (scripts/lib/pinned-lane.sh). When neither works, the visual specs are held out of
  # the run and the gate fails ONCE, naming the cause, after the other e2e specs ran.
  # Without this, a machine without the container failed every screenshot separately
  # with "snapshot doesn't exist …-darwin.png" (decktalk: 17 of them for one cause).
  # OPENWOP_CI_E2E_VISUAL=0 holds them out on purpose and prints SKIPPED.
  e2e_visual_ws=""; e2e_visual_ignore=""; e2e_visual_blocked=""; e2e_visual_outcome="pinned"
  e2e_visual_specs="$(node "$ROOT/scripts/check-pinned-baselines.mjs" --list-visual-specs | paste -s -d, -)"
  if [ -z "$e2e_visual_specs" ]; then
    e2e_visual_outcome="none"
    skip "pinned visual lane: SKIPPED — no e2e spec asserts a screenshot"
  elif [ "${OPENWOP_CI_E2E_VISUAL:-}" = "0" ]; then
    e2e_visual_ignore="$e2e_visual_specs"; e2e_visual_outcome="skipped"
    skip "pinned visual lane: SKIPPED — explicitly disabled via OPENWOP_CI_E2E_VISUAL=0; $e2e_visual_specs did NOT run"
  else
    # shellcheck source=lib/pinned-lane.sh
    . "$ROOT/scripts/lib/pinned-lane.sh"
    if pinned_lane_resolve "$ROOT"; then
      e2e_visual_ws="$PINNED_LANE_WS"
      echo "  pinned visual lane: $PINNED_LANE_HOW at $e2e_visual_ws ($e2e_visual_specs compare against -pinned)"
    else
      e2e_visual_ignore="$e2e_visual_specs"; e2e_visual_blocked="$PINNED_LANE_BLOCKED"; e2e_visual_outcome="NOT-RUNNING"
      echo "  pinned visual lane not running: $e2e_visual_blocked; $e2e_visual_specs held out, the gate fails after the other e2e specs" >&2
    fi
  fi
  # <<< pinned visual lane
  # The suite outgrew its backend-less design (#2344): modal/collab/feature-route
  # specs drive test/login through the Vite proxy. Boot the built backend with
  # the exact test-seam env documented in e2e/support/session.ts, gate on a real
  # login-201 readiness probe, and always tear it down.
  #
  # PACKS MUST BE DETERMINISTIC (H33, 2026-08-16). `node lib/index.js` is an
  # ENTRY-POINT boot, so without `OPENWOP_MOUNT_LOCAL_PACKS=false` it re-points
  # every `~/.openwop-packs` symlink at THIS checkout (the CLAUDE.md pack hazard,
  # and the reason `packs:prune` found 202 dangling links after two worktrees
  # were removed) — and it READS that shared, mutable directory as the
  # registry-install root of the workflow-chain gallery. The `/builder` visual
  # snapshot promoted to this gate (DSYS-4) renders that gallery, and the gallery
  # orders chains by ROOT (registry dir first, in-tree `examples/` second), so
  # its pixels were a function of whatever the machine held at the moment: the
  # baseline recorded on the morning of 2026-08-16 failed on plain `main` the
  # same afternoon (+438px, 1 973 696 px, same tiles reordered), reproduced in
  # two worktrees, zero source difference. A pixel baseline over machine state is
  # not a regression detector. So: the boot gets its OWN pack dir holding THIS
  # checkout's vendored `packs/` (symlinks — byte-identical to the tree under
  # test; the same construction the conformance runner uses), and never touches
  # `~/.openwop-packs`. The chain gallery then comes from `examples/` alone and
  # is a function of the commit.
  #
  # ADR 0626 P2 — "a function of the commit" WAS THE REMAINING PROBLEM, not the
  # end state. Every chain pack under `examples/` renders a gallery card, so any
  # feature team that adds a chain OR merely rewords one reflows the page and
  # invalidates the baseline. Measured: 15959px (2026-08-16 baseline) → 17598px
  # after three added packs, then → 17946px one day later because #3617/#3621
  # gave `people-hr` an extra sentence and two params. Nobody re-recorded,
  # because this lane is `@advisory` and the gate exits 0 while it is red — so it
  # sat red for ~2 weeks with the diagnosis already written down.
  #
  # So the gallery is now a function of the SPEC: the boot points at the pinned
  # fixture beside the spec and drops the in-tree examples root. Adding or
  # rewording a chain no longer touches these pixels; changing the fixture is a
  # deliberate edit to a visual contract, which is what a baseline should track.
  # The fixture is small on purpose — three packs, ~12 KB — so the recorded PNGs
  # stay small and a real regression is visible in the diff rather than lost in a
  # 17 000px page.
  # Pack dir + backend boot + login-201 readiness: scripts/lib/e2e-backend.sh (shared with
  # the pinned-baseline generator, so both record and check against one backend).
  . "$ROOT/scripts/lib/e2e-backend.sh"
  e2e_backend_start || exit 1
  e2e_rc=0
  # TWO PASSES (ADR 0509 Phase 2). The required pass excludes @serial/@advisory;
  # the separate pass runs those at --workers=1 and records its own outcome.
  # Correction 2026-10-27: collab's undo corruption also reproduces synchronously
  # without a browser or network. It is not established correct by isolation.
  # See docs/steward/COLLAB-UNDO-INVESTIGATION.md for the red reproducer.
  # The proxy target names the transient backend; the browser stays on SAME-ORIGIN
  # `/api`. That lets the test-login cookie ride from `page.request` to the SPA.
  # An absolute backend URL makes the app cross-origin and silently splits the
  # authenticated page from its fixtures (see e2e/support/session.ts).
  ( cd "$ROOT/frontend/react" \
      && OPENWOP_E2E_PORT="$E2E_PORT_FE" \
         OPENWOP_DEV_PROXY_TARGET="http://localhost:$E2E_PORT_BE" \
         VITE_OPENWOP_BASE_URL="/api" \
         VITE_OPENWOP_SSE_BASE_URL="http://localhost:$E2E_PORT_BE" \
         OPENWOP_E2E_PINNED_WS="$e2e_visual_ws" \
         OPENWOP_E2E_IGNORE="$e2e_visual_ignore" \
         npm run test:e2e -- --output=test-results/required ) || e2e_rc=$?
  # The @serial/@advisory pass is ADVISORY — it runs, it is reported, it does NOT
  # fail the gate.
  #
  # ADR 1206 — the screenshot suites (@visual, including the `/builder` snapshot) run in
  # NEITHER pass. They failed only on intended UI changes; they are re-recorded on the PR
  # by scripts/visual-rebaseline.sh and checked for drift by scripts/visual-nightly.sh.
  #
  # @serial describes scheduling, not correctness. Collab remains advisory
  # under ADR 0509; its known undo defect still needs repair. @advisory includes
  # a visual contract that runs while it earns promotion stability evidence.
  # `/builder` now uses
  # its own pinned chain-pack fixture, so an intentional layout or fixture change
  # may re-record its baseline after visual review; it must never be re-recorded
  # merely to erase an unexplained red. The original load-only rationale was
  # retracted in ADR 0509's 2026-08-02 correction and disproved for the reproduced
  # undo failure on 2026-10-27. This comment correction does not change policy.
  #
  # It still EXECUTES, and its outcome is ledgered, so "is collab actually passing?"
  # stays a decidable question rather than quietly rotting. What it is not, is a
  # promise the gate enforces.
  e2e_serial_rc=0
  # Each Playwright invocation clears its outputDir. Separate sibling paths keep
  # required failures intact when the advisory pass starts (train 258, ADR 0509).
  # An interrupted required pass must proceed directly to owned cleanup, not
  # start another browser while the resource monitor is shutting the gate down.
  if [ "$e2e_rc" != "130" ] && [ "$e2e_rc" != "143" ]; then
  ( cd "$ROOT/frontend/react" \
      && OPENWOP_E2E_PORT="$E2E_PORT_FE" \
         OPENWOP_DEV_PROXY_TARGET="http://localhost:$E2E_PORT_BE" \
         VITE_OPENWOP_BASE_URL="/api" \
         VITE_OPENWOP_SSE_BASE_URL="http://localhost:$E2E_PORT_BE" \
         OPENWOP_E2E_PINNED_WS="$e2e_visual_ws" \
         OPENWOP_E2E_IGNORE="$e2e_visual_ignore" \
         npm run test:e2e:serial -- --output=test-results/advisory ) || e2e_serial_rc=$?
  fi
  if [ "$e2e_serial_rc" != "0" ]; then
    printf '\n\033[33m⚠ advisory: the @serial/@advisory e2e pass (collab) FAILED — not failing THIS step.\033[0m\n'
    printf '  Deliberately non-fatal here. It is NOT a promise about the whole gate —\n'
    printf '  a failing collab can leave state behind; see ADR 0509 Phase 4. Check with:\n'
    printf '    npm run ci:e2e-report\n'
  fi
  # ONLY our own PID. The previous port sweep is what made this unsafe to promote.
  e2e_backend_stop
  # PROCESS EXIT IS NOT PORT RELEASE. `kill` returns before the socket is freed,
  # and Playwright's webServer is a separate child besides. The next stage starts
  # immediately, so wait for the ports themselves to go quiet — this is the exact
  # window that took the gate down.
  for port in "$E2E_PORT_BE" "$E2E_PORT_FE"; do
    for _ in $(seq 1 15); do
      gate_port_in_use "$port" || break
      sleep 1
    done
    if gate_port_in_use "$port"; then
      # FATAL, not a warning. Continuing here is exactly the bug this loop exists
      # to prevent: the next stage collides and dies on "port already used", and a
      # warning nobody reads is not a fix. 15s is generous for a socket to close;
      # if it has not, something is genuinely still holding it and the next stage
      # cannot succeed anyway. Fail where the cause is, not two stages later.
      echo "error: :$port is STILL HELD after the e2e stage (waited 15s)." >&2
      echo "  A later stage would collide on it and report a confusing failure." >&2
      echo "  Something outlived teardown — check for an orphaned vite/node child." >&2
      exit 1
    fi
  done
  e2e_ledger_outcome="ran:pass;serial=$([ "$e2e_serial_rc" = "0" ] && echo pass || echo FAIL)"
  [ "$e2e_rc" = "0" ] || e2e_ledger_outcome="ran:fail"
  e2e_ledger_outcome="$e2e_ledger_outcome;visual=$e2e_visual_outcome"
  # ADR 1210 D1: ONE line for a pinned lane that is not running, never a pass.
  if [ -n "$e2e_visual_blocked" ]; then
    echo "error: pinned visual lane not running: $e2e_visual_blocked; $PINNED_LANE_START_HINT" >&2
    [ "$e2e_rc" = "0" ] && { e2e_rc=1; e2e_ledger_outcome="ran:fail;visual=NOT-RUNNING"; }
  fi
  [ "$e2e_rc" = "0" ] || { ledger_append "${OPENWOP_CI_E2E_LEDGER:-$ROOT/.openwop-ci-e2e-ledger}" "$e2e_ledger_outcome"; exit "$e2e_rc"; }
else
  # LOUD skip — names the exact blocker and how to clear it, so "green" is never
  # mistaken for "covered". This is the honest half of the Phase 3 compromise:
  # the auto path is a gate for machines that can run it, not a guarantee.
  # Only reachable via an EXPLICIT OPENWOP_CI_E2E=0. Still loud: an intentional
  # opt-out is fine, but it must never read as "covered".
  skip "frontend e2e — ${e2e_blocked:-opted out}; the browser lane did NOT run"
  e2e_ledger_outcome="skipped:${e2e_blocked:-forced-off}"
fi

# ── PHASE 4b: MAKE THE ESCALATION CRITERION DECIDABLE ────────────────────────
# Phase 4's stated gate was "green across a meaningful number of merges" — which
# was never defined, never instrumented, and never recorded. A criterion nobody
# can evaluate is never discharged; it just sits there making the half-measure
# look like progress. That is the failure this ADR warned about, committed by the
# ADR itself.
#
# So every gate run appends one line here. It answers the only two questions that
# decide whether promotion is real coverage or theatre: did the browser lane
# actually RUN, and if not, WHY. `npm run ci:e2e-report` summarises it.
#
# Local and gitignored — this is a developer's own history, not shared state, and
# certainly not something to commit.
e2e_ledger="${OPENWOP_CI_E2E_LEDGER:-$ROOT/.openwop-ci-e2e-ledger}"
ledger_append "$e2e_ledger" "${e2e_ledger_outcome:-unset}"

if [ "${OPENWOP_CI_E2E_ROUTES:-0}" = "1" ]; then
  step "frontend: e2e routes (live — boots a backend, render-smokes every feature route)"
  bash "$ROOT/scripts/e2e-routes.sh"
else
  skip "frontend e2e routes (set OPENWOP_CI_E2E_ROUTES=1; boots a backend + needs Chromium)"
fi

# CSP runtime gate (CC-4): the hosted ci.yml runs check:csp-runtime, but this
# local mirror previously omitted it, so the enforcing-CSP check ran NOWHERE
# while hosted Actions is down. It needs a browser — so rather than hiding it
# behind an opt-in flag, AUTO-DETECT Chromium and run it whenever a browser is
# available (still forceable via OPENWOP_CI_E2E=1; only skipped when no browser).
chromium_available() {
  command -v google-chrome >/dev/null 2>&1 && return 0
  command -v chromium >/dev/null 2>&1 && return 0
  command -v chromium-browser >/dev/null 2>&1 && return 0
  # Playwright-managed Chromium (linux + mac cache locations).
  ls -d "$HOME/.cache/ms-playwright/chromium-"* >/dev/null 2>&1 && return 0
  ls -d "$HOME/Library/Caches/ms-playwright/chromium-"* >/dev/null 2>&1 && return 0
  return 1
}
if [ "${OPENWOP_CI_E2E:-0}" = "1" ] || chromium_available; then
  step "frontend: CSP runtime (enforcing-CSP, all routes — Chromium detected)"
  ( cd "$ROOT/frontend/react" && npm run check:csp-runtime )
else
  skip "frontend CSP runtime (no Chromium found; install Playwright Chromium or set OPENWOP_CI_E2E=1)"
fi

# Dependency advisory gate (CC-3): surface known CVEs in the production
# dependency trees. Two tiers:
#   - HIGH/CRITICAL → ALWAYS BLOCKING. A high+ CVE in a prod dep is a real
#     deploy risk; it must not ship green. (This is the genuine CVE gate that
#     was previously missing.)
#   - MODERATE → advisory by default (|| true) so a newly-filed moderate
#     advisory — e.g. the observability-only @opentelemetry chain — doesn't
#     block a release out of nowhere. Set OPENWOP_CI_AUDIT_STRICT=1 to make the
#     moderate tier blocking too.
audit_strict="${OPENWOP_CI_AUDIT_STRICT:-0}"
step "deps: npm audit (backend+frontend production; desktop all deps) — high/critical blocking, with expiring exceptions"
# Was a bare `npm audit --omit=dev --audit-level=high`. That is right until an
# advisory has NO fix — then the gate is red forever, and a permanently-red gate
# gets bypassed or quietly lowered, which is worse than the advisory. It is now a
# checker with an explicit, dated, justified exception list
# (scripts/audit-exceptions.json): an unexcepted high/critical still blocks, and
# so does an EXPIRED or a STALE exception, so the list cannot decay into a
# suppression file. See scripts/check-audit.mjs for why `npm audit fix` was the
# wrong answer here — it reports zero vulnerabilities while breaking every glob.
node "$ROOT/scripts/check-audit.mjs"
step "deps: npm audit (production) — moderate (advisory unless OPENWOP_CI_AUDIT_STRICT=1)"
for d in backend/typescript frontend/react; do
  if [ "$audit_strict" = "1" ]; then
    ( cd "$ROOT/$d" && npm audit --omit=dev --audit-level=moderate )
  else
    ( cd "$ROOT/$d" && npm audit --omit=dev --audit-level=moderate || true )
  fi
done

# DATE-BOMB lane. A test mixing a fixed-date fixture with a real-clock read passes
# until a calendar date, then fails long after the commit that armed it and
# implicates whoever is nearest (#2623). Advancing the clock fires that class in
# CI instead.
#
# THE FRONTEND ARM IS NOT OPT-IN ANY MORE (2026-09-01). The opt-in was justified
# by "it doubles suite time and the class is rare", and both halves were measured
# false for this workspace:
#
#   - COST. The frontend sweep is one extra frontend suite: 69.45s, against
#     66.49s for the normal frontend run in the same gate. On a ~20-minute gate
#     that is ~6%. "Doubles suite time" is true of the BACKEND arm (14.5k tests),
#     which is why that one stays opt-in below.
#   - RARITY. On 2026-09-01 `PublicBookingManagePage.test.tsx` detonated AGAIN —
#     the same file whose 2026-08-18 detonation is the reason this lane exists
#     (H72/H74, cited by name in `src/test/clock-shift.ts`). It had even been
#     PARTIALLY fixed: fake timers were enabled for the whole describe block but
#     `setSystemTime` was only called inside one helper, so the two tests that
#     never called it ran on the real clock. A partial fix to a time bomb resets
#     the fuse rather than removing it, and leaves the file grepping as fixed.
#
# So the lane built to catch this class was present, correct, and OFF while the
# exact defect it was built for recurred in the exact file that motivated it.
# An opt-in gate for a recurring class is a gate whose default is the failure.
step "backend: conformance at TARGET MAJOR 2 — background result (ADR 0863 D6)"
bg_lane_join conformance-m2

step "frontend: date-bomb sweep (clock advanced ${OPENWOP_CLOCKSHIFT_DAYS:-365} days)"
# CONFIRM A RED IN ISOLATION (2026-09-29). This second full run of the suite reds
# 1-2 files on unrelated diffs — MEASURED five times, five different files (e.g.
# `CanvasPresentPage.test.tsx`, `e2eLaneWiring.test.ts`), each passing ALONE under
# the same shift and passing un-shifted earlier in the same gate. That is
# cross-file interference inside a 840-file parallel run, not a date bomb, and it
# made `npm run ci` red on work that could not have caused it.
#
# A real date bomb is a property of ONE test and fires deterministically when run
# alone under the shifted clock. So a red here is re-run file-by-file, isolated,
# under the SAME shift, and the gate fails if any file fails again — detection
# is preserved; only interference is filtered. It stays FAIL-CLOSED when no
# failing file can be named (a crash) or when more than 5 files fail (a mass
# failure is not interference).
# The X's must END the template. BSD mktemp (macOS) only substitutes a trailing
# run, so `…XXXXXX.json` was created LITERALLY under that name: every gate on
# the machine shared one file, and a run killed mid-sweep left it behind, after
# which every later gate died here with "mkstemp failed … File exists" — green
# through 3,700 test files and red on a temp name (seen 2026-10-01).
#
# ADR 0918 — THE SWEEP FOLLOWS THE FRONTEND LANE'S SELECTION. Under enforce it
# shifts the clock for the files Tracegate ran (must-run + audit), not all ~1,055.
# A NEW bomb rides a changed test or changed code a test executes, so it is in
# the selection. An UNCHANGED file whose bomb date drifts into the 365-day window
# is caught the day it does: the lane runs FULL in a gate at least once every
# 24 h, and the sweep runs whole with it, ~364 days before the bomb goes off.
SWEEP_ARGS=()
if [ "$FE_TG_MODE" = enforce ]; then SWEEP_ARGS=(${FE_TG_ARGS[@]+"${FE_TG_ARGS[@]}"}); fi
SWEEP_JSON="$(mktemp "${TMPDIR:-/tmp}/owp-clockshift-sweep.XXXXXX")"
[ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ] || printf 'ci run artifact (clockshift-sweep): %s\n' "$SWEEP_JSON"
if [ "$FE_TG_MODE" = enforce ] && [ "${#SWEEP_ARGS[@]}" -eq 0 ]; then
  echo "date-bomb sweep: Tracegate selected no frontend file at this tree, so there is nothing to shift (the whole sweep runs with the next FULL frontend lane, ≤ 24 h)."
elif [ "$FE_TG_MODE" = enforce ]; then
  echo "date-bomb sweep: the frontend lane's selection — ${#SWEEP_ARGS[@]} file(s); the whole sweep runs with the next FULL lane (ADR 0918)."
fi
if [ "$FE_TG_MODE" = enforce ] && [ "${#SWEEP_ARGS[@]}" -eq 0 ]; then
  :
elif ! { cw_begin sweep; sweep_rc=0
         ( cd "$ROOT/frontend/react" && cw_watch && env ${CW_ENV[@]+"${CW_ENV[@]}"} OPENWOP_CI_CLOCKSHIFT=1 npm run test -- --reporter=default --reporter=json --outputFile="$SWEEP_JSON" ${SWEEP_ARGS[@]+"${SWEEP_ARGS[@]}"} ) || sweep_rc=$?
         cw_end sweep "$sweep_rc"; [ "$sweep_rc" -eq 0 ]; }; then
  sweep_failed="$(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const root = process.argv[2] + "/";
    for (const t of r.testResults ?? []) if (t.status === "failed") console.log(t.name.startsWith(root) ? t.name.slice(root.length) : t.name);
  ' "$SWEEP_JSON" "$ROOT/frontend/react" 2>/dev/null || true)"
  sweep_n="$(printf '%s' "$sweep_failed" | grep -c . || true)"
  if [ "$sweep_n" -eq 0 ] || [ "$sweep_n" -gt 5 ]; then
    echo "date-bomb sweep: ${sweep_n} failing file(s) identified — not confirmable in isolation; failing closed." >&2
    if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -f "$SWEEP_JSON"; fi
    exit 1
  fi
  echo "date-bomb sweep: ${sweep_n} file(s) red in the parallel run — confirming each ALONE under the same clock shift:"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if ( cd "$ROOT/frontend/react" && OPENWOP_CI_CLOCKSHIFT=1 node node_modules/vitest/vitest.mjs run "$f" > /dev/null 2>&1 ); then
      echo "  interference (passes alone under the shift): $f"
    else
      echo "  CONFIRMED date-bomb / deterministic failure: $f" >&2
      ( cd "$ROOT/frontend/react" && OPENWOP_CI_CLOCKSHIFT=1 node node_modules/vitest/vitest.mjs run "$f" ) || true
      if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -f "$SWEEP_JSON"; fi
      exit 1
    fi
  done <<< "$sweep_failed"
fi
if [ "${OPENWOP_CI_KEEP_RUN_ARTIFACTS:-0}" != 1 ]; then rm -f "$SWEEP_JSON"; fi
# The lane AND the whole sweep passed: only now may the next 24 h of gates enforce.
if [ "$FE_TG_MODE" = shadow ]; then node "$TG" full-done --lane frontend || echo "tracegate: full-done failed (ignored)"; fi

# NON-VACUITY FLOOR, and it runs unconditionally BECAUSE the sweep above now
# does. A sweep that runs and asserts nothing is the next failure in this
# sequence — the setup file could be dropped from `setupFiles`, or the env var
# renamed, and the suite would still go green under a step named "date-bomb
# sweep". Cheap: one probe test per workspace, not a suite.
step "date-bomb sweep: the clock is really shifted (non-vacuity)"
node "$ROOT/scripts/check-clockshift-armed.mjs"

# The BACKEND arm stays opt-in — 14.5k tests is a real doubling.
if [ "${OPENWOP_CI_CLOCKSHIFT:-0}" = "1" ]; then
  step "backend: date-bomb sweep (clock advanced ${OPENWOP_CLOCKSHIFT_DAYS:-365} days)"
  # Same split as the backend lane: the load-sensitive files run after, on one worker.
  # The quarantine's tiers run here too, both BLOCKING: a date bomb is deterministic,
  # so the sweep has no flake to forgive (ADR 1231). The merged exclude file is removed.
  ( TG_MODE=off; TG_ARGS=(); be_split_selection || exit 1
    sweep_rc=0
    ( cd "$ROOT/backend/typescript" \
      && OPENWOP_VITEST_EXCLUDE_LIST="$BE_EXCLUDE_FILE" OPENWOP_CI_CLOCKSHIFT=1 OPENWOP_SKIP_TESTCONTAINERS=1 npm run test \
      && { [ "$(( ${#BE_SER_ARGS[@]} + ${#BE_NB_ARGS[@]} ))" -eq 0 ] || OPENWOP_CI_CLOCKSHIFT=1 OPENWOP_SKIP_TESTCONTAINERS=1 npm run test -- --maxWorkers=1 --no-file-parallelism ${BE_SER_ARGS[@]+"${BE_SER_ARGS[@]}"} ${BE_NB_ARGS[@]+"${BE_NB_ARGS[@]}"}; } ) || sweep_rc=$?
    [ "$BE_EXCLUDE_FILE" = "$BE_SERIAL_LIST" ] || rm -f "$BE_EXCLUDE_FILE"
    exit "$sweep_rc" )
else
  skip "date-bomb sweep, BACKEND (set OPENWOP_CI_CLOCKSHIFT=1; the frontend arm above always runs)"
fi

if [ "${OPENWOP_CI_LIVE:-0}" = "1" ]; then
  step "backend: live pgvector / pg-sql / opensearch (testcontainers)"
  ( cd "$ROOT/backend/typescript" && OPENWOP_PGVECTOR_LIVE=1 npm run test -- test/pgvector-postgres-live.test.ts )
  ( cd "$ROOT/backend/typescript" && OPENWOP_PG_SQL_LIVE=1 npm run test -- test/pg-sql-live.test.ts )
  ( cd "$ROOT/backend/typescript" && OPENWOP_OPENSEARCH_LIVE=1 npm run test -- test/opensearch-live.test.ts )
  # H59 — the STORAGE adapter itself, against a real Postgres.
  #
  # This file existed and ran in NO lane: the suite step above sets
  # OPENWOP_SKIP_TESTCONTAINERS=1 unconditionally, this block named only the
  # three *-live specs, and the hosted workflow has been disabled since
  # 2026-07-21. So the production adapter's dispatch outbox (FOR UPDATE SKIP
  # LOCKED), ADR 0549 idempotency ledger (lease/reclaim/CAS) and ADR 0551
  # workspace CAS were witnessed by nothing that executes — while
  # `storage-postgres.test.ts` ran a hand-written pg-mem DOUBLE with no lease,
  # no reclaim, no CAS and a no-op release.
  #
  # OPENWOP_STORAGE_PARITY_LIVE=1 hard-requires Docker, matching the three
  # specs above: without it the file skips, and a skip inside a lane reads as a
  # pass — which is the defect being closed, not a style preference.
  step "backend: live storage-adapter parity (outbox / idempotency ledger / workspace CAS)"
  ( cd "$ROOT/backend/typescript" && OPENWOP_STORAGE_PARITY_LIVE=1 npm run test -- test/storage-adapter-parity-testcontainers.test.ts )
  # Same H59 class, found by grade-tests (8f wave 1, 2026-10-18): the GOV-5
  # multi-instance retention lease on real Postgres ran in NO lane — its header
  # credited a "dedicated CI job" that is the disabled hosted workflow.
  # OPENWOP_PG_RETENTION_LIVE=1 hard-requires Docker, like the specs above.
  step "backend: live retention-sweep lease (GOV-5, real Postgres)"
  ( cd "$ROOT/backend/typescript" && OPENWOP_PG_RETENTION_LIVE=1 npm run test -- test/retention-sweep-pg-concurrency.test.ts )
else
  skip "backend live adapters + storage parity (set OPENWOP_CI_LIVE=1; needs Docker)"
fi

# ADR 1200 (SEC-6) — every `*-postgres-live` file against a REAL Postgres, each
# in its own scratch database. Opt-in: the suite above runs with
# OPENWOP_SKIP_TESTCONTAINERS=1 and no OPENWOP_PG_TEST_DSN, so these 25 files
# report SKIPPED in every gate, and a skip reads as a pass (the H59 class). The
# lane fails a file that skips. Making it required is blocked on Postgres being
# provisioned on every gate machine (ADR 1200 §SEC-6).
if [ "${OPENWOP_CI_PG_LIVE:-0}" = "1" ]; then
  step "backend: real-Postgres lane (every *-postgres-live file, OPENWOP_PG_TEST_DSN)"
  if [ -z "${OPENWOP_PG_TEST_DSN:-}" ]; then
    echo "OPENWOP_CI_PG_LIVE=1 needs OPENWOP_PG_TEST_DSN (a superuser DSN on a local or scratch Postgres)." >&2
    exit 1
  fi
  bash "$ROOT/scripts/pg-live-lane.sh"
else
  skip "real-Postgres lane (set OPENWOP_CI_PG_LIVE=1 and OPENWOP_PG_TEST_DSN; ADR 1200 SEC-6)"
fi

if [ "${OPENWOP_CI_LIVE:-0}" = "1" ]; then
  step "registry parity: examples/*-packs vs packs.openwop.dev (day-1 UX P10/E4)"
  bash "$ROOT/scripts/check-registry-parity.sh"
else
  skip "registry parity check (set OPENWOP_CI_LIVE=1; needs network)"
fi

# ADR 0550 P2 Lane 2 — conformance against the RELEASE ARTIFACT, not source.
#
# Deliberately NOT in the default gate. `npm run ci` is THE merge gate with
# hosted Actions disabled, so it must stay runnable on a machine without a
# Docker daemon; making it Docker-dependent is a worse failure than this lane
# running less often. Cost is not the reason — MEASURED 2026-08-13: ~16-20s for
# a warm rebuild after a real source change, once .dockerignore cut the context
# from 549M to 412kB.
#
# The `skip` line matters as much as the step: a lane nobody invokes is a gate
# that cannot fail, and printing its absence on every ordinary run is how this
# repo keeps that visible.
# NOT on OPENWOP_CI_LIVE yet, and the reason is recorded rather than hidden.
#
# MEASURED 2026-08-13 against the image: 418 files collected (no collection
# loss), 2541 passed, **16 failed across 10 files**. Those failures are NOT yet
# attributed. Every one identified so far is callback-shaped — the compat
# provider, the OIDC issuer, the webhook subscriber — i.e. scenarios where the
# HOST must call back into the suite. In-process that is free loopback; from a
# container 127.0.0.1 is the container itself, so the call cannot land. That is
# an environment gap, not evidence of non-conformance.
#
# Wiring a red lane into ci:full would block every unrelated PR, which is the
# same reasoning ADR 0550 P1 used for its quarantine — and reporting these as
# host failures would repeat the misattribution that quarantine cost two days.
# So the lane is opt-in until the callback path is solved (container→host
# reachability) and each failure is individually attributed to host or harness.
if [ "${OPENWOP_CI_RELEASE_CONFORMANCE:-0}" = "1" ]; then
  step "conformance: release artifact (container boot, ADR 0550 P2 Lane 2)"
  bash "$ROOT/scripts/release-conformance.sh"
else
  skip "release-artifact conformance (set OPENWOP_CI_RELEASE_CONFORMANCE=1; needs Docker — 1 remaining, dispositioned: webhook-signed-delivery pins a 127.0.0.1 subscriber the container cannot reach, ADR 0550 P2)"
fi

# ADR 0880 — collect the background Tracegate ingests (they never fail the gate).
step "tracegate: footprints recorded (background result)"
bg_lane_join tracegate-backend
bg_lane_join tracegate-frontend

# H101 — the LAST thing the gate does is check it tested one tree. A green whose
# inputs moved underneath it is worse than a red: it is a claim about a commit
# that was never in the state this run measured. Deliberately FATAL — refusing the
# ledger row stops the false record persisting, but only a non-zero exit stops the
# operator believing the green.
if ! tree_unchanged; then
  printf '\n\033[31m✗ GATE VOID — the working tree changed while this run was in progress.\033[0m\n' >&2
  printf '  Steps ran against different tree states, so the result describes no commit.\n' >&2
  printf '  Nothing here is evidence for or against the change. Commit or stash the\n' >&2
  printf '  edit and re-run from a settled tree (H101).\n' >&2
  exit 1
fi

printf '\n\033[1;32m✅ local CI gate passed\033[0m\n'
