#!/usr/bin/env bash
# tracegate-daemon.sh — ADR 0880 P3/P4: keep the Tracegate ledger warm in the
# background, so gates find verdicts already waiting.
#
#   scripts/tracegate-daemon.sh tick        one unit of work, then exit
#   scripts/tracegate-daemon.sh nightly     the nightly full run, now
#   scripts/tracegate-daemon.sh install [--env KEY=VALUE]…
#                                           run `tick` every 20 min (LaunchAgent, this user only);
#                                           each --env (and OPENWOP_RELEASE_BUS_HOST when set) joins
#                                           the plist's ONE EnvironmentVariables dict
#   scripts/tracegate-daemon.sh uninstall
#   scripts/tracegate-daemon.sh status
#
# ONE UNIT OF WORK per tick, in this order:
#   1. NIGHTLY (01:00–05:59 local, once per 20 h): a FULL shadow run of both
#      lanes on origin/main. It refreshes every footprint, checks every reusable
#      verdict (a failure there is a MISS, exactly as in a gate), and runs the
#      two stale-entry checks that enforce-mode gates hand to it: the frontend
#      live-fetch allowlist and (since 2026-10-14) the backend event-payload
#      ratchet's stale admissions (ADR 0702).
#   2. PRE-GATE one open PR not done yet: merge its head onto the CURRENT
#      origin/main (what a train will build), run only the files that merge can
#      affect, and record their footprints. A merge train holding that PR then
#      reuses them: the train tree differs from that merge only by the OTHER PRs
#      and by how far main has moved (ADR 0880 §Composition).
#      CORRECTED 2026-10-13: the first version ran the PR head AS PUSHED. A head
#      75 commits behind main had a different lockfile, so all 2,540 backend files
#      had to run, for a docs-only PR. It was retried 4 times and a starting gate
#      killed every attempt. Each PR is now tried at most 3 times per head, and a
#      PR that does not merge cleanly is skipped (the train cannot use it either).
#   2b. PROVE THE NEXT TRAIN (ADR 1237 P4): build origin/main + the PRs the next
#      train will take, in its order and batches, and record footprints there,
#      before it launches. By default this comes BEFORE step 2 (the next train is
#      the most valuable tree to have proven); see speculate_one.
#   2a. PACKAGE RECORDING (01:00–05:59 local, once per 20 h, after the nightly):
#      the tracegate-ci package's own whole-lane recording (ADR 1028 P1), since
#      the package reuses no footprint older than 72 h. See package_record.
#   3. SYNC the ledger with the other machine, if `config.json` names one (P4).
#
# IT YIELDS TO GATES, ALWAYS. It starts nothing while any suite, gate, waiting
# gate or merge train is live (scripts/preflight-suite.sh --check, the gate claim,
# a waiting `--ci-exec`), and checks again before every batch.
#
# MID-BATCH, THE BROKER STOPS IT (ADR 0974 P2, 2026-10-25). Each tick's work runs
# under a real, preemptible broker lease (`main.mjs lease --class daemon`). Gates,
# trains, deploys and measurements register with `observe --yield` (broker
# invariant I11), so the moment one appears the broker asks the lease to yield: the
# wrapper SIGTERMs this tick's whole process group and exits 75. Under memory
# pressure the broker also sheds the lease (I9), which the polling never did.
# The 5-second `pgrep` poll for gates mid-batch STAYS ON as a backstop.
# CORRECTED 2026-10-26: P2 retired that poll, and on this machine the broker
# server had been started from a stale checkout whose broker predates I11, so it
# ignored `--yield`: train 234's gate waited 180 s on a daemon batch. A server
# keeps the code it started with, and any client can start one from any tree.
# So the poll is back, and a tick whose broker runs different broker code than
# this checkout does not take a lease at all (broker_stale). Neither does a
# broker that cannot be reached (the lease exits 2), nor OPENWOP_DAEMON_YIELD=legacy.
# The server itself runs from a dedicated worktree, `<checkout>-broker`
# (scripts/vendor/tracegate-ci/VENDORED.md): never delete it under a live server.
# A train in ANY repo on this machine also counts as a gate, from its claim through
# its installs, through its machine-wide marker (scripts/lib/ci-claims.sh).
# Its vitest runs at
# utility QoS + nice (see PRIORITY below) with two
# workers, in batches of 60 files, each ingested on its own. A killed batch
# records nothing, because a footprint needs a verdict.
#
# PRIORITY: `taskpolicy -c utility` + `nice`, NOT `taskpolicy -b`. MEASURED
# 2026-10-13 at load ~70: a backend `npm ci` under `-b` (background QoS, which also
# throttles I/O hard) made no progress in 17 minutes; the same install at normal
# priority took 16 s. Background QoS starves work rather than deprioritising it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMON="$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON")"
LEDGER="${OPENWOP_TRACEGATE_LEDGER:-$COMMON/tracegate}"
WORK="${OPENWOP_TRACEGATE_WORK:-$(dirname "$MAIN_CHECKOUT")/$(basename "$MAIN_CHECKOUT")-tracegate-work}"

# ADR 1253 P0: the stage-times log (scripts/lib/stage-times.sh). Proofs and the
# nightly are where full suites run now, so they write rows too: a log, never an
# input, and best-effort. DAEMON_ST_RUN is set by each run that writes a run-total.
DAEMON_ST_RUN=""; DAEMON_ST_MODE=""; DAEMON_ST_T0=0
if [ -f "$ROOT/scripts/lib/stage-times.sh" ]; then
  # shellcheck source=lib/stage-times.sh
  . "$ROOT/scripts/lib/stage-times.sh"
else
  stage_row_as() { :; }
fi
daemon_st_begin() { # daemon_st_begin <mode>
  DAEMON_ST_RUN="$(date -u +%Y%m%dT%H%M%SZ)-$$-$1"; DAEMON_ST_MODE="$1"; DAEMON_ST_T0=$(date +%s)
}
daemon_st_row() { # daemon_st_row <kind> <name> <start epoch> <secs> <rc>
  [ -n "$DAEMON_ST_RUN" ] || return 0
  stage_row_as "$DAEMON_ST_RUN" "$(git -C "$WORK" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)" \
    "$DAEMON_ST_MODE" "$1" "$2" "$(( $3 - DAEMON_ST_T0 ))" "$4" "$5"
}
TOOLS="${OPENWOP_TRACEGATE_TOOLS:-$(dirname "$MAIN_CHECKOUT")/$(basename "$MAIN_CHECKOUT")-tracegate-tools}"
LABEL="dev.openwop.tracegate"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$LEDGER/daemon.log"
DONE="$LEDGER/daemon-done.tsv"
ATTEMPTS="$LEDGER/daemon-attempts.tsv"
NIGHTLY="$LEDGER/nightly.tsv"
BATCH="${OPENWOP_TRACEGATE_BATCH:-60}"
mkdir -p "$LEDGER"

# Under the LaunchAgent, stdout and stderr ARE the log, so a `tee -a "$LOG"` there
# wrote every line twice (the first day's log: 194 lines, half of them copies).
# install_agent sets OPENWOP_TRACEGATE_STDOUT_IS_LOG=1; by hand, tee as before.
logpipe() { if [ "${OPENWOP_TRACEGATE_STDOUT_IS_LOG:-}" = 1 ]; then cat; else tee -a "$LOG"; fi; }
say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | logpipe; }
# epoch_date EPOCH [DATE_ARGS…] — `date` for a Unix epoch on GNU and BSD alike. GNU takes
# `-d @N`; BSD (macOS) takes `-r N`, which on GNU means a reference FILE ("date: N: No
# such file or directory" on every Linux runner). BSD rejects `-d` outright, so GNU first.
epoch_date() { local e="$1"; shift; date -d "@$e" "$@" 2>/dev/null || date -r "$e" "$@"; }
# PRIO — the background QoS prefix (see PRIORITY above): macOS's `taskpolicy -c utility`, or
# nothing where there is no taskpolicy (Linux), where `exec taskpolicy …` would fail 127.
PRIO=(); if command -v taskpolicy >/dev/null 2>&1; then PRIO=(taskpolicy -c utility); fi

# ── yielding ──────────────────────────────────────────────────────────────────
if [ -f "$ROOT/scripts/lib/ci-claims.sh" ]; then . "$ROOT/scripts/lib/ci-claims.sh"; else ci_claims_live() { :; }; fi
gate_live() {
  [ -d "$COMMON/preflight-suite.claim" ] && return 0
  pgrep -f 'preflight-suite\.sh --ci-exec' >/dev/null 2>&1 && return 0
  pgrep -f 'scripts/merge-train\.sh' >/dev/null 2>&1 && return 0
  # A train in ANY repo on this machine, from its claim through its installs
  # (scripts/lib/ci-claims.sh, 2026-10-26).
  [ -n "$(ci_claims_live)" ] && return 0
  return 1
}
busy() {
  gate_live && return 0
  # Any live suite from another checkout (the detector every gate uses). Our own
  # worktree's processes are excluded by it, so the daemon never blocks itself.
  ( cd "$WORK" 2>/dev/null || cd "$ROOT"; bash "$ROOT/scripts/preflight-suite.sh" --check >/dev/null 2>&1 ) || return 0
  # Load above the core count is someone else's work; come back later.
  local load cores
  # macOS sysctl, else Linux /proc (read as preflight-suite.sh's load1/ncpu do): on Linux the
  # sysctl reads were empty, so the daemon never yielded to load at all.
  load="$( { sysctl -n vm.loadavg 2>/dev/null || cat /proc/loadavg 2>/dev/null; } | tr -d '{}' | awk '{print int($1)}')"
  cores="$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 8)"
  [ "${load:-0}" -gt "$cores" ] && return 0
  return 1
}
# Mid-run polling, under a lease too: a backstop for a broker that does not stop us
# (see the header; the 2026-10-26 correction).
yield_mid_run() {
  gate_live && return 0
  # Holding the slot as class prove: a train or pre-pr waiter queued behind us
  # outranks us, so give the slot back after this batch.
  [ "${OPENWOP_DAEMON_PROVING:-}" = 1 ] && higher_class_waiting && return 0
  return 1
}
# A train or pre-pr ticket in the heavy slot's queue (scripts/heavy.sh writes
# `<owner> waiting since <ts> class=<class>…`). Tickets without a class (older
# copies) are read by owner name, as heavy.sh reads them.
higher_class_waiting() {
  local q="${OPENWOP_HEAVY_QUEUE_DIR:-$HOME/.openwop-heavy-queue}" t line owner
  [ -d "$q" ] || return 1
  for t in "$q"/*; do
    [ -f "$t" ] || continue
    line="$(head -1 "$t" 2>/dev/null)" || continue
    case "$line" in
      *" class=train"*|*" class=pre-pr"*) return 0 ;;
      *" class="*) continue ;;
    esac
    owner="${line%% *}"
    case "$owner" in
      *:deploy|*:deploy:*|*main-health*|*:health|*:health:*) ;;
      drain:*|night:*|heartbeat:*|rm:*|smash-gate:*|train:*|*:train|*:train:*|*:train-*|*:ci|*:ci-quick) return 0 ;;
    esac
  done
  return 1
}
# broker_stale — 0 when a broker server is running from broker code that differs
# from this checkout's: its core.mjs hashes differently, or changed on disk after
# the server started (git moved that tree under it). Its I11 yield is then not
# trusted. No server, or one we cannot read, is not stale: the lease starts ours.
broker_stale() {
  local host pid cmd main core theirs ours started mtime
  host="$(printf '%s' "${OPENWOP_TRACEGATE_HOST:-$(hostname -s 2>/dev/null || hostname)}" | tr -c 'A-Za-z0-9_-' '_')"
  pid="$(cat "$LEDGER/broker/$host/broker.pid" 2>/dev/null)" || return 1
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  cmd="$(ps -o command= -p "$pid" 2>/dev/null)" || return 1
  main="$(printf '%s\n' "$cmd" | grep -oE '[^ ]*/src/broker/main\.mjs' | head -1)"
  [ -n "$main" ] || return 1
  core="$(dirname "$main")/core.mjs"
  theirs="$(shasum -a 256 "$core" 2>/dev/null | cut -d' ' -f1)"
  ours="$(shasum -a 256 "$ROOT/scripts/vendor/tracegate-ci/src/broker/core.mjs" 2>/dev/null | cut -d' ' -f1)"
  [ -n "$theirs" ] && [ -n "$ours" ] || return 1
  [ "$theirs" != "$ours" ] && { BROKER_STALE_WHY="pid $pid serves $core, which differs from this checkout's"; return 0; }
  # BSD first (macOS), then GNU; on Linux the BSD-only forms read 0 and silently disabled
  # this check.
  local lstart; lstart="$(ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ')"
  started="$(LC_ALL=C date -j -f '%a %b %d %T %Y' "$lstart" +%s 2>/dev/null || LC_ALL=C date -d "$lstart" +%s 2>/dev/null || echo 0)"
  mtime="$(stat -f %m "$core" 2>/dev/null || stat -c %Y "$core" 2>/dev/null || echo 0)"
  [ "$started" -gt 0 ] && [ "$mtime" -gt "$started" ] && { BROKER_STALE_WHY="pid $pid started before $core last changed"; return 0; }
  return 1
}
kill_tree() { # kill_tree <pid> — our own process tree only (never pkill by pattern)
  local p="$1" c
  for c in $(pgrep -P "$p" 2>/dev/null); do kill_tree "$c"; done
  kill "$p" 2>/dev/null || true
}

# ── the lock: one daemon at a time ────────────────────────────────────────────
LOCK="$LEDGER/daemon.lock"
take_lock() {
  if mkdir "$LOCK" 2>/dev/null; then echo $$ > "$LOCK/pid"; trap 'rm -rf "$LOCK"' EXIT; return 0; fi
  local holder; holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then return 1; fi
  rm -rf "$LOCK"; mkdir "$LOCK" && echo $$ > "$LOCK/pid" && trap 'rm -rf "$LOCK"' EXIT
}

# ── the work worktree ─────────────────────────────────────────────────────────
fetch_origin() { # a failed fetch (no credentials under launchd, a network blip) is not fatal
  # GIT_TERMINAL_PROMPT=0: there is no terminal under launchd, so a credential
  # helper that cannot answer (the `gh` token lives in the login keychain, which
  # launchd cannot always read) must fail at once, not try to prompt. The raw
  # `fatal: could not read Username … Device not configured` used to land in the
  # log untimestamped; it is now one dated line that says what the tick does.
  local err
  err=$(GIT_TERMINAL_PROMPT=0 git -C "$MAIN_CHECKOUT" fetch -q origin "$@" 2>&1 >/dev/null) && return 0
  say "git fetch failed (${err%%$'\n'*}) — working from the refs already fetched (origin/main $(git -C "$MAIN_CHECKOUT" rev-parse --short origin/main 2>/dev/null))"
  return 1
}
checkout_work() { # checkout_work <commit>
  fetch_origin || true
  [ -d "$WORK" ] || git -C "$MAIN_CHECKOUT" worktree add -q --detach "$WORK" origin/main
  if [ -n "$(git -C "$WORK" status --porcelain --untracked-files=no)" ]; then
    say "work worktree $WORK is dirty — not touching it"; return 1
  fi
  git -C "$WORK" checkout -q --detach "$1"
  ensure_work_deps
}
ensure_work_deps() {
  local lane dir sha
  # The root holds the tracegate-ci PACKAGE (ADR 1028 P1a), which package_record runs.
  for lane in . backend/typescript frontend/react; do
    dir="$WORK/$lane"; [ -f "$dir/package-lock.json" ] || continue
    sha="$(shasum -a 256 "$dir/package-lock.json" | cut -d' ' -f1)"
    if [ "$(cat "$dir/node_modules/.tracegate-lock-sha" 2>/dev/null)" != "$sha" ]; then
      say "installing $lane dependencies for $(git -C "$WORK" rev-parse --short HEAD)"
      # npm 10.9.8 for the backend and root, never the local npm (CLAUDE.md, ADR 0739).
      if [ "$lane" != frontend/react ]; then ( cd "$dir" && nice -n 10 npx -y npm@10.9.8 ci --no-audit --no-fund >/dev/null 2>&1 ); else ( cd "$dir" && nice -n 10 npm ci --no-audit --no-fund >/dev/null 2>&1 ); fi
      echo "$sha" > "$dir/node_modules/.tracegate-lock-sha"
    fi
  done
  # WASI-GATE-1: the gate syncs the CPython-WASI asset, so the daemon must too, or
  # it records a SKIPPED escape suite as a reusable green. OPENWOP_REQUIRE_WASI
  # (exported below) turns a failed sync into a red file, whose footprint is dropped.
  bash "$WORK/scripts/sync-pythonwasm.sh" >/dev/null 2>&1 || say "python-wasi sync failed — the WASI tests will run red, not skip"
}
export OPENWOP_REQUIRE_WASI=1

TG() { OPENWOP_TRACEGATE_ROOT="$WORK" node "$ROOT/scripts/tracegate.mjs" "$@"; }

# recheck_misses <lane> <dir> <run> — the gate's miss re-check, for the daemon (the gate's tg_recheck_reds also re-runs ordinary reds; the nightly does not).
# A MISS suspends the lane for 14 days. The gate re-runs each miss ONCE, alone, at
# the same tree, and triages a pass as `flake`; the daemon did not, so a nightly
# miss stayed untriaged and suspended enforcement for everyone (four on
# 2026-10-19). Same rule here: a pass alone is triaged `flake`, a fail stays a
# MISS, and every recheck keeps its log under $LEDGER/daemon-logs so the
# Received diff can be read. Returns 3 if it yielded to a gate.
recheck_misses() {
  local lane="$1" dir="$2" run="$3" f rel h log vp
  [ -s "$run/misses.txt" ] || return 0
  h="$(git -C "$WORK" rev-parse HEAD | cut -c1-12)"
  mkdir -p "$LEDGER/daemon-logs"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    rel="${f#"$dir"/}"
    if gate_live; then say "a gate appeared before re-checking $rel — yielding"; return 3; fi
    log="$LEDGER/daemon-logs/$(date -u +%Y%m%dT%H%M%SZ)-recheck-$(basename "$rel").log"
    say "re-running the MISS $rel alone at $h"
    ( cd "$WORK/$dir" && exec ${PRIO[@]+"${PRIO[@]}"} nice -n 15 env OPENWOP_VITEST_NO_WAIT=1 \
        $( [ "$lane" = backend ] && echo OPENWOP_SKIP_TESTCONTAINERS=1 ) node node_modules/vitest/vitest.mjs run --maxWorkers=1 "$rel" ) > "$log" 2>&1 &
    vp=$!
    while kill -0 "$vp" 2>/dev/null; do
      if yield_mid_run; then say "a gate appeared mid-recheck — killing pid $vp and yielding"; kill_tree "$vp"; wait "$vp" 2>/dev/null || true; return 3; fi
      sleep 5
    done
    if wait "$vp"; then
      TG triage --lane "$lane" --file "$f" --head "$h" --verdict flake | logpipe
      say "$rel PASSED alone at $h: triaged flake (log $log)"
    else
      say "$rel FAILS alone at $h too: a real MISS (recorder hole, P0); the lane stays suspended. Log: $log"
    fi
  done < "$run/misses.txt"
  return 0
}

# run_lane <lane> <mode> — select at the work HEAD, run in yielding batches, ingest.
# Returns 3 if it yielded to a gate. Writes the full-run report when mode=shadow.
# Leaves LANE_RC (0 = every batch green) and LANE_FAILED (comma-separated failing
# files, repo-relative) for the caller.
LANE_RC=0; LANE_FAILED=""
run_lane() {
  local lane="$1" mode="$2" dir run files n i rc=0
  LANE_RC=0; LANE_FAILED=""
  case "$lane" in backend) dir=backend/typescript ;; frontend) dir=frontend/react ;; esac
  run="$(mktemp -d "${TMPDIR:-/tmp}/owp-tracegate-daemon-$lane.XXXXXX")"
  CUR_RUN="$run" # removed by the TERM trap if the broker stops this tick
  TG select --lane "$lane" --run "$run" --mode "$mode" --audit 0 | logpipe
  files=(); while IFS= read -r f; do [ -n "$f" ] && files+=("$f"); done < "$run/selected.txt"
  if [ "$mode" != shadow ]; then
    # Pre-gating runs only what this head can affect: the files select would make
    # a gate run. (`selected.txt` under shadow lists everything; recompute.)
    files=(); while IFS= read -r f; do [ -n "$f" ] && files+=("$WORK/$f"); done < <(node -e '
      const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
      for (const [f,d] of Object.entries(p.decisions)) if (d.run) console.log(f)' "$run/predict.json")
  fi
  n=${#files[@]}
  local st_t0; st_t0=$(date +%s)
  say "$lane at $(git -C "$WORK" rev-parse --short HEAD): $n file(s) to run ($mode)"
  local extra=()
  [ "$lane" = frontend ] && [ "$mode" = shadow ] && { : > "$run/live-fetch.audit"; extra=(OPENWOP_LIVE_FETCH_AUDIT="$run/live-fetch.audit"); }
  # ADR 0968 P2: the daemon is the ONLY recorder of the boot split (count-mode
  # coverage, +12.5% wall), so no gate pays for it (user decision 2026-10-24).
  [ "$lane" = backend ] && extra=(OPENWOP_SKIP_TESTCONTAINERS=1 OPENWOP_TRACEGATE_BOOT=1)
  # ADR 0702 — a full run is the only run that can prove an admission stale, so
  # the nightly records payload samples (one file per process; batches share it).
  [ "$lane" = backend ] && [ "$mode" = shadow ] && { mkdir -p "$run/payload"; extra+=(OPENWOP_PAYLOAD_AUDIT="$run/payload"); }
  # ADR 1237 P2: the nightly's cold verdicts, for proofline_ab_nightly (report mode only).
  [ "$lane" = backend ] && [ "$mode" = shadow ] && [ -n "${PL_AB_DIR:-}" ] && extra+=(OPENWOP_VITEST_VERDICTS="$PL_AB_DIR/cold.jsonl")
  for (( i = 0; i < n; i += BATCH )); do
    if gate_live; then say "a gate appeared — yielding"; rm -rf "$run"; return 3; fi
    local b="$run/b$i"; mkdir -p "$b"; cp "$run/predict.json" "$b/predict.json"
    ( cd "$WORK/$dir" && exec ${PRIO[@]+"${PRIO[@]}"} nice -n 15 env OPENWOP_VITEST_NO_WAIT=1 OPENWOP_TRACEGATE_RECORD="$b" ${extra[@]+"${extra[@]}"} \
        node node_modules/vitest/vitest.mjs run --maxWorkers=2 "${files[@]:i:BATCH}" ) >> "$b/vitest.log" 2>&1 &
    local vp=$!
    while kill -0 "$vp" 2>/dev/null; do
      if yield_mid_run; then say "a gate appeared mid-batch — killing our batch (pid $vp) and yielding"; kill_tree "$vp"; wait "$vp" 2>/dev/null || true; rm -rf "$run"; return 3; fi
      sleep 5
    done
    if ! wait "$vp"; then
      rc=1
      # Keep the red batch's output: without it a MISS cannot be read (2026-10-19:
      # four nightly misses went untriaged because the run dir, logs included,
      # was deleted). Under the ledger, beside daemon.log.
      mkdir -p "$LEDGER/daemon-logs"
      cp "$b/vitest.log" "$LEDGER/daemon-logs/$(date -u +%Y%m%dT%H%M%SZ)-$lane-batch$i.log" 2>/dev/null || true
    fi
    TG ingest --lane "$lane" --run "$b" --expect-head "$(git -C "$WORK" rev-parse HEAD)" | logpipe
    # Merge this batch's verdicts into the run's for the report (shadow only).
    [ "$mode" = shadow ] && node -e '
      const fs=require("fs"),[a,b]=process.argv.slice(1);
      let A; try { A=JSON.parse(fs.readFileSync(a,"utf8")); } catch { A={testResults:[]}; }
      let B; try { B=JSON.parse(fs.readFileSync(b,"utf8")); } catch { B={testResults:[]}; }
      A.testResults.push(...(B.testResults||[])); fs.writeFileSync(a, JSON.stringify(A));' "$run/results.json" "$b/results.json"
    # The failing files, for the pre-gate verdict (scripts/train-ready.mjs reads it).
    node -e '
      let j; try { j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); } catch { process.exit(0); }
      for (const t of j.testResults||[]) if (t.status==="failed") console.log(require("path").relative(process.argv[2], t.name))' \
      "$b/results.json" "$WORK" >> "$run/failed.txt" 2>/dev/null || true
    rm -rf "$b/raw" "$b/codes"
  done
  LANE_RC=$rc; LANE_FAILED=""
  # Only a lane that ran to the end gets a row: a yield (return 3 above) is not a duration.
  daemon_st_row lane-total "$lane" "$st_t0" "$(( $(date +%s) - st_t0 ))" "$rc"
  daemon_st_row files "$lane" "$st_t0" "$n" 0
  [ -s "$run/failed.txt" ] && LANE_FAILED="$(paste -sd, - < "$run/failed.txt")"
  if [ "$mode" = shadow ]; then
    TG report --lane "$lane" --run "$run" | logpipe
    recheck_misses "$lane" "$dir" "$run" || { rm -rf "$run"; return 3; }
    if [ "$lane" = frontend ]; then
      local stale=0
      ( cd "$WORK" && node scripts/check-live-fetch-stale.mjs "$run/live-fetch.audit" ) >> "$LOG" 2>&1 || stale=1
      printf '%s\t%s\tlive-fetch-stale\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(git -C "$WORK" rev-parse --short=12 HEAD)" "$([ $stale -eq 0 ] && echo pass || echo FAIL)" >> "$NIGHTLY"
    fi
    if [ "$lane" = backend ]; then
      # The full ratchet, stale check included: enforce-mode gates pass --no-stale.
      local pa=0
      ( cd "$WORK" && OPENWOP_PAYLOAD_AUDIT="$run/payload" node scripts/audit-event-payloads.mjs --ratchet ) >> "$LOG" 2>&1 || pa=1
      printf '%s\t%s\tpayload-ratchet\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(git -C "$WORK" rev-parse --short=12 HEAD)" "$([ $pa -eq 0 ] && echo pass || echo FAIL)" >> "$NIGHTLY"
    fi
    # A complete, green full run whose stale check passed spares a gate the
    # full lane for 24 h (ADR 0880 D5 correction). Anything less records nothing.
    # NOT for the frontend (ADR 0918): its full-done also licenses gates to run
    # the date-bomb sweep on their selection only, and this run does no sweep.
    # The frontend's backstop is the gate's own FULL lane + whole sweep.
    if [ "$lane" != frontend ] && [ $rc -eq 0 ] && [ "${stale:-0}" -eq 0 ] && [ "${pa:-0}" -eq 0 ]; then TG full-done --lane "$lane" | logpipe; fi
  fi
  printf '%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(git -C "$WORK" rev-parse --short=12 HEAD)" "$lane" "$([ $rc -eq 0 ] && echo green || echo RED)" >> "$NIGHTLY.lanes"
  rm -rf "$run"
  return 0
}

nightly() {
  checkout_work origin/main || return 0
  local lane
  # ADR 1237 P2 — in report mode the warm-pool A/B runs here, not in gates (see
  # proofline_ab_nightly). The backend lane below records each file's cold verdict.
  PL_AB_DIR=""
  if [ "${OPENWOP_PROOFLINE_AB:-report}" = report ]; then
    PL_AB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/owp-proofline-ab-nightly.XXXXXX")"; : > "$PL_AB_DIR/exclude.txt"
  fi
  daemon_st_begin nightly
  local st_rc=0
  for lane in backend frontend; do
    run_lane "$lane" shadow || { [ -z "$PL_AB_DIR" ] || rm -rf "$PL_AB_DIR"; return 0; }
    [ "$LANE_RC" = 0 ] || st_rc=1
  done
  daemon_st_row run-total total "$DAEMON_ST_T0" "$(( $(date +%s) - DAEMON_ST_T0 ))" "$st_rc"
  date +%s > "$LEDGER/nightly.last"
  say "nightly full run complete at $(git -C "$WORK" rev-parse --short HEAD)"
  # After nightly.last: a stopped or failed A/B never costs the nightly its record.
  [ -z "$PL_AB_DIR" ] || proofline_ab_nightly "$PL_AB_DIR" || true
}

# ── the warm-pool verdict A/B, off the gate (ADR 1237 P2, 2026-12-19) ─────────
# In REPORT mode (OPENWOP_PROOFLINE_AB unset or `report`, the default) the A/B
# decides nothing, so gates no longer run it (scripts/ci.sh, "proofline A/B setup"):
# it cost up to 50.7 min of a FULL gate. The nightly runs it instead: the backend
# lane's cold verdicts (OPENWOP_VITEST_VERDICTS, recorded by run_lane), then the
# whole lane again WARM at the same tree, compared by the gate's own
# scripts/lib/proofline-ab-lane.sh and logged to the same
# <git-common-dir>/proofline/ab-diffs.tsv. `on`, `off` and any other value: not here
# (`on` runs and enforces it in the gate; `off` skips it everywhere).
# It yields to gates like a batch: a gate before or during the warm pass stops it,
# and a stopped pass logs nothing.
proofline_ab_nightly() { # proofline_ab_nightly <ab dir> → 0 done or skipped, 3 yielded
  local d="$1" head vp rc=0
  if [ ! -s "$d/cold.jsonl" ]; then say "proofline A/B: the nightly recorded no cold backend verdicts — skipped"; rm -rf "$d"; return 0; fi
  if [ ! -f "$WORK/scripts/lib/proofline-ab-lane.sh" ]; then say "proofline A/B: no scripts/lib/proofline-ab-lane.sh at this tree — skipped"; rm -rf "$d"; return 0; fi
  if gate_live; then say "proofline A/B: a gate appeared — yielding"; rm -rf "$d"; return 3; fi
  head="$(git -C "$WORK" rev-parse HEAD)"
  mkdir -p "$COMMON/proofline"
  local tsv="$COMMON/proofline/ab-diffs.tsv" before
  before="$(wc -l < "$tsv" 2>/dev/null | tr -d ' ' || echo 0)"
  say "proofline A/B (report mode, off the gate): the backend lane again, warm, at $(git -C "$WORK" rev-parse --short HEAD)"
  ( . "$WORK/scripts/lib/proofline-ab-lane.sh"
    export OPENWOP_PROOFLINE_AB=report OPENWOP_VITEST_NO_WAIT=1
    export OPENWOP_PROOFLINE_AB_WARM_CMD="${OPENWOP_PROOFLINE_AB_WARM_CMD:-${PRIO[*]+${PRIO[*]} }nice -n 15 npm run test --}"
    proofline_ab_lane "$WORK/backend/typescript" "$d" "$d/exclude.txt" "$tsv" "$head" ) >> "$LOG" 2>&1 &
  vp=$!
  while kill -0 "$vp" 2>/dev/null; do
    if yield_mid_run; then say "proofline A/B: a gate appeared mid-pass — killing it (pid $vp) and yielding"; kill_tree "$vp"; wait "$vp" 2>/dev/null || true; rm -rf "$d"; return 3; fi
    sleep 5
  done
  wait "$vp" || rc=$?
  # A P0 (a new ab-diffs row) or a failed comparison keeps the warm pass's log.
  if [ "$rc" -ne 0 ] || [ "$(wc -l < "$tsv" 2>/dev/null | tr -d ' ' || echo 0)" != "${before:-0}" ]; then
    mkdir -p "$LEDGER/daemon-logs"; cp "$d/warm.log" "$LEDGER/daemon-logs/$(date -u +%Y%m%dT%H%M%SZ)-proofline-ab-warm.log" 2>/dev/null || true
  fi
  say "proofline A/B: done (exit $rc; P0s, if any, are in $tsv)"
  rm -rf "$d"
  return 0
}

# ── the PACKAGE's recording (ADR 1028 P1) ─────────────────────────────────────
# The package reuses no footprint older than 72 h, and nothing else records for it:
# from 2026-11-20 every P1 compare row had the package selecting the whole frontend
# lane (1315 of 1332 files "footprint older than 72 h"), so none of them counted.
# So once per 20 h, in the nightly window and only after the nightly is done, the
# tick records each lane in OPENWOP_PACKAGE_RECORD_LANES (default: frontend) with
# `tracegate-package.sh record`, at origin/main. It runs inside this tick's daemon
# lease, so a gate, train or deploy stops it as it stops the nightly; a tick without
# a lease (legacy yielding) records nothing, as `record` never runs outside one.
PKG_LEDGER="${TRACEGATE_PACKAGE_LEDGER:-$COMMON/tracegate-package}"
PKG_RECORD_LANES="${OPENWOP_PACKAGE_RECORD_LANES-frontend}"
# A lane whose recording FAILED twice in the last 20 h is not tried again until the 20 h
# pass: each try is a whole lane (~6.5 min for the frontend), and a tick comes every
# 20 min. A run the broker stopped (75) is not a failure and does not count.
PKG_RECORD_MAX_FAILS="${OPENWOP_PACKAGE_RECORD_MAX_FAILS:-2}"
package_record_due() { # package_record_due → 0 with PKG_DUE set to the lanes due
  local lane last now since fails
  now="$(date +%s)"; PKG_DUE=""
  since="$(epoch_date $((now - 72000)) -u +%Y-%m-%dT%H:%M:%SZ)"
  for lane in $PKG_RECORD_LANES; do
    last="$(cat "$PKG_LEDGER/record-$lane.last" 2>/dev/null || echo 0)"
    [ $((now - last)) -ge 72000 ] || continue
    fails="$(awk -F'\t' -v s="$since" -v l="$lane" '$1 >= s && $3 == l && $4 != 0 && $4 != 75' "$PKG_LEDGER/record.tsv" 2>/dev/null | wc -l | tr -d ' ')"
    if [ "${fails:-0}" -ge "$PKG_RECORD_MAX_FAILS" ]; then say "package recording $lane failed $fails time(s) in 20 h — not trying again until that has passed"; continue; fi
    PKG_DUE="$PKG_DUE $lane"
  done
  [ -n "$PKG_DUE" ]
}
package_record() {
  [ "${DAEMON_YIELD:-}" = broker ] || { say "package recording needs this tick's broker lease — skipped"; return 1; }
  checkout_work origin/main || return 1
  mkdir -p "$PKG_LEDGER"
  local lane rc t0
  for lane in $PKG_DUE; do
    if gate_live; then say "a gate appeared before the package recording of $lane — yielding"; return 0; fi
    say "package recording $lane at $(git -C "$WORK" rev-parse --short HEAD)"
    t0="$(date +%s)"; rc=0
    ( cd "$WORK" && TRACEGATE_PACKAGE_LEDGER="$PKG_LEDGER" TRACEGATE_PACKAGE_NO_LEASE=1 OPENWOP_VITEST_NO_WAIT=1 \
        exec ${PRIO[@]+"${PRIO[@]}"} nice -n 15 bash scripts/tracegate-package.sh record "$lane" ) >> "$LEDGER/package-record.log" 2>&1 || rc=$?
    printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(git -C "$WORK" rev-parse --short=12 HEAD)" "$lane" "$rc" "$(( $(date +%s) - t0 ))" >> "$PKG_LEDGER/record.tsv"
    if [ "$rc" = 0 ]; then date +%s > "$PKG_LEDGER/record-$lane.last"; say "package recording $lane done in $(( $(date +%s) - t0 ))s"
    else say "package recording $lane exited $rc (log $LEDGER/package-record.log); it is tried again next tick, at most $PKG_RECORD_MAX_FAILS failures per 20 h"; return 0; fi
  done
}

# THE PRE-GATE VERDICT (2026-11-30). daemon-done.tsv says only that a head WAS
# pre-gated, green or red: run_lane returns 0 either way, and a head that does not
# merge cleanly is written there too. So a train could not ask "did this head
# already pass?". Each finished pre-gate now also appends one row here:
#   <time> <pr> <oid> <main> <verdict: green|red|conflict> <backend> <frontend> <failing files>
# <main> is the origin/main the head was merged onto; a lane is green, RED or
# "-" (not run). It covers ONLY the two vitest lanes, at the files that merge can
# affect (Tracegate's enforce selection, no audit) — not builds, typechecks, lint,
# conformance, e2e or the date-bomb sweep. scripts/train-ready.mjs reads it.
VERDICTS="$LEDGER/pregate-verdicts.tsv"
record_pregate_verdict() { # record_pregate_verdict <pr> <oid> <main> <verdict> <backend> <frontend> <failed>
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" "$5" "$6" "${7:--}" >> "$VERDICTS"
}

pregate_one() {
  command -v gh >/dev/null 2>&1 || return 1
  local list pr oid n main
  list="$(cd "$MAIN_CHECKOUT" && gh pr list --state open --base main --limit 40 --json number,headRefOid,isDraft,updatedAt \
          --jq 'sort_by(.updatedAt) | reverse | .[] | select(.isDraft|not) | "\(.number) \(.headRefOid)"' 2>/dev/null)" || return 1
  while read -r pr oid; do
    [ -n "$oid" ] || continue
    grep -q "	$oid\$" "$DONE" 2>/dev/null && continue
    n="$(grep -c "	$oid\$" "$ATTEMPTS" 2>/dev/null || true)"
    [ "${n:-0}" -ge 3 ] && continue
    git -C "$MAIN_CHECKOUT" fetch -q origin "$oid" 2>/dev/null || git -C "$MAIN_CHECKOUT" fetch -q origin "pull/$pr/head" 2>/dev/null || continue
    checkout_work origin/main || return 1
    main="$(git -C "$WORK" rev-parse --short=12 HEAD)"
    if ! git -C "$WORK" -c user.name=tracegate -c user.email=tracegate@localhost merge -q --no-edit --no-ff "$oid" >/dev/null 2>&1; then
      git -C "$WORK" merge --abort 2>/dev/null || true
      git -C "$WORK" checkout -q --detach origin/main
      say "#$pr does not merge cleanly onto main $main — skipping it (a train could not use it either)"
      printf '%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pr" "$oid" >> "$DONE"
      record_pregate_verdict "$pr" "$oid" "$main" conflict - - -
      continue
    fi
    ensure_work_deps
    printf '%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pr" "$oid" >> "$ATTEMPTS"
    say "pre-gating #$pr (${oid:0:9}) merged onto main $main"
    local be fe failed=""
    run_lane backend enforce || return 0
    be="$([ "$LANE_RC" = 0 ] && echo green || echo RED)"; failed="$LANE_FAILED"
    run_lane frontend enforce || return 0
    fe="$([ "$LANE_RC" = 0 ] && echo green || echo RED)"; failed="${failed:+$failed${LANE_FAILED:+,}}$LANE_FAILED"
    record_pregate_verdict "$pr" "$oid" "$main" "$([ "$be$fe" = greengreen ] && echo green || echo red)" "$be" "$fe" "$failed"
    printf '%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$pr" "$oid" >> "$DONE"
    return 0
  done <<< "$list"
  return 1
}

# ── the speculative prover (ADR 1237 P4) ─────────────────────────────────────
# Pre-gating proves each PR head ALONE on main. A train builds main + its PRs in
# order, and a file that the COMBINATION can affect still runs in the train's gate.
# So the prover builds the exact tree the next train will build, before it is
# launched, and records footprints there: a train whose tree matches finds every
# green verdict waiting ("green at <proof>, nothing it depends on changed": an
# identical tree is an empty diff), and one whose main has moved still composes
# from it like any other footprint.
#
# THE COMPOSITION is the drain's (scripts/lib/train-compose.sh, the SAME code
# drain-backlog.sh runs: red heads, never-merge, bus void/ready, the batch cap),
# then merge-train.sh's own filters: a head already red in a train < 24 h ago is
# dropped, and the adaptive window (scripts/lib/train-window.mjs) splits the PRs
# into batches. It proves cumulative prefixes, batch 1 first: main + batch 1 is the
# next gate's tree; main + batches 1..2 is the one after, if batch 1 lands green.
# Merges are merge-train's (`merge --no-ff`, the PR head in queue order), so the
# tree is the train's tree byte for byte; only the commit's metadata differs.
#
# It is ONE unit of work like a pre-gate, under the same lease, yielding the same
# way (any gate, train, suite or load stops it), runs the same enforce selection
# with no audit, and records nothing a gate trusts beyond footprints: every
# Tracegate rule (72 h, audit, misses, drops) applies to them unchanged.
#   speculate-verdicts.tsv  <time> <main> <prs: n:oid,…> <depth> <tree> <verdict> <backend> <frontend> <failed>
#   speculate-done.tsv      one key per composition proved (or that did not merge)
#   OPENWOP_DAEMON_SPECULATE=first (default: before pre-gating) | after | off
#   OPENWOP_DAEMON_SPECULATE_DEPTH (default 2): how many batches ahead
#   OPENWOP_DAEMON_ROLE=local (default) | prover | consumer | both (or ledger
#     config.json "proofs": {"role": …}): publish this machine's proofs after each
#     tick, fetch the other machines' before each tick (scripts/lib/tracegate-remote.mjs)
#   OPENWOP_DAEMON_REPO_NAME (default the main checkout's directory name): the
#     drain's name for this repo, which its red list and the bus requests use
#   OPENWOP_DAEMON_PROVE_SLOT=on (default) | off: prove in the heavy slot as class
#     `prove` (below).
#
# THE PROVE CLASS (ADR 1237 P4; user decision 2026-12-08). Proving a composition
# takes the machine's heavy slot (scripts/heavy.sh) as class `prove`, ranked
# above agent jobs and below pre-pr checks and trains; aging and the per-class
# bounds apply as for every class. So a tick that finds the machine busy only
# with a SUITE (not a gate) still runs its prove step: it queues in the slot
# ahead of agent waiters instead of skipping. While it holds the slot it yields
# mid-run to a live gate (as before) and to a train or pre-pr waiter queued in
# the slot, so a higher class waits at most one batch. A prove that waits past
# its max wait (3600 s) gives up and the next tick re-plans on the new main.
SPEC_DONE="$LEDGER/speculate-done.tsv"
SPEC_VERDICTS="$LEDGER/speculate-verdicts.tsv"
SPEC_ATTEMPTS="$LEDGER/speculate-attempts.tsv"
. "$ROOT/scripts/lib/train-compose.sh"
# speculate_plan <name> <pairs> — the batches the next train would gate, one line
# each, as "n:oid n:oid …". Pure: reads only the drain's and the train's ledgers.
speculate_plan() {
  local name="$1" pairs="$2" kept="" p n oid cutoff red_ledger window line
  # stdout IS the plan (speculate_one reads it with $(…)). train_compose logs its
  # skips and READY reorders through say, which writes to stdout via logpipe, so
  # its output goes to stderr here; say's tee still writes the log (review of #6689).
  RED_LIST="${OPENWOP_DRAIN_LOGS:-$HOME/.config/openwop/night-reports}/drain-red.tsv" DEFER="" \
    train_compose "$name" "$pairs" "$(train_batch_for "$name")" >&2
  red_ledger="${OPENWOP_TRAIN_RED_LEDGER:-$COMMON/train-red-heads.tsv}"
  cutoff="$(date -u -v-24H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
  for n in $TRAIN_PRS; do
    oid=""; for p in $pairs; do [ "${p%%:*}" = "$n" ] && oid="${p#*:}"; done
    [ -n "$oid" ] || continue
    # merge-train.sh's red_known: this exact head already reddened a train < 24 h ago.
    if [ -r "$red_ledger" ] && awk -F'\t' -v p="$n" -v o="$oid" -v c="$cutoff" '$1==p && $2==o && $3>=c {f=1} END {exit f?0:1}' "$red_ledger"; then continue; fi
    kept="$kept $n:$oid"
  done
  kept="${kept# }"
  [ -n "$kept" ] || return 0
  window="$(node "$ROOT/scripts/lib/train-window.mjs" get --root "$MAIN_CHECKOUT" 2>/dev/null || echo 0)"
  local nums=(); for p in $kept; do nums+=("${p%%:*}"); done
  if [ "${OPENWOP_TRAIN_ADR1229:-on}" != off ] && [ "${OPENWOP_TRAIN_ADAPTIVE:-on}" != off ] && [ "${window:-0}" -gt 0 ] 2>/dev/null && [ "${#nums[@]}" -gt "$window" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      local out=""; for n in $line; do for p in $kept; do [ "${p%%:*}" = "$n" ] && out="$out $p"; done; done
      echo "${out# }"
    done < <(node "$ROOT/scripts/lib/train-window.mjs" chunks --size "$window" "${nums[@]}")
  else
    echo "$kept"
  fi
}
# The drain's own listing (scripts/drain-backlog.sh), from the main checkout.
speculate_pairs() {
  (cd "$MAIN_CHECKOUT" && gh pr list --state open --json number,mergeable,changedFiles,baseRefName,isDraft,headRefOid --limit 200 \
    --jq '[.[]|select((.mergeable|test("CONFLICTING")|not) and (.isDraft|not) and .baseRefName=="main")]|sort_by(.changedFiles)|map("\(.number):\(.headRefOid)")|join(" ")' 2>/dev/null)
}
record_speculation() { # <main> <prs> <depth> <tree> <verdict> <backend> <frontend> <failed>
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" "$5" "$6" "$7" "${8:--}" >> "$SPEC_VERDICTS"
}
# prove_via_slot — prove inside the heavy slot (class prove)? Not when switched
# off, when there is no heavy.sh, or when this process already holds the slot.
prove_via_slot() {
  [ "${OPENWOP_DAEMON_PROVE_SLOT:-on}" != off ] || return 1
  [ -f "$ROOT/scripts/heavy.sh" ] || return 1
  [ -z "${OPENWOP_HEAVY_HELD:-}" ] || return 1
  return 0
}
# speculate_prove <main> <depth> <spec> <key> — build main + the batches and prove
# both lanes on that exact tree. 0 done (or yielded), 1 the work tree failed.
speculate_prove() {
  local main="$1" k="$2" spec="$3" key="$4" pr tree be fe failed
  checkout_work "$main" || return 1
  for pr in $spec; do
    if ! git -C "$WORK" -c user.name=tracegate -c user.email=tracegate@localhost merge -q --no-ff --no-edit -m "train: #${pr%%:*} (speculative)" "${pr#*:}" >/dev/null 2>&1; then
      git -C "$WORK" merge --abort 2>/dev/null || true
      git -C "$WORK" checkout -q --detach "$main"
      say "speculation: #${pr%%:*} does not merge onto main ${main:0:12} + the PRs before it — a train would drop it; not proving this composition"
      record_speculation "${main:0:12}" "${spec// /,}" "$k" - conflict - - "#${pr%%:*}"
      printf '%s\n' "$key" >> "$SPEC_DONE"
      return 0
    fi
  done
  ensure_work_deps
  printf '%s\n' "$key" >> "$SPEC_ATTEMPTS"
  tree="$(git -C "$WORK" rev-parse 'HEAD^{tree}')"
  say "proving the next train's tree: main ${main:0:12} + ${spec} (batch depth $k, tree ${tree:0:12})"
  daemon_st_begin prove
  run_lane backend enforce || return 0
  be="$([ "$LANE_RC" = 0 ] && echo green || echo RED)"; failed="$LANE_FAILED"
  run_lane frontend enforce || return 0
  fe="$([ "$LANE_RC" = 0 ] && echo green || echo RED)"; failed="${failed:+$failed${LANE_FAILED:+,}}$LANE_FAILED"
  record_speculation "${main:0:12}" "${spec// /,}" "$k" "${tree:0:12}" "$([ "$be$fe" = greengreen ] && echo green || echo red)" "$be" "$fe" "$failed"
  daemon_st_row run-total total "$DAEMON_ST_T0" "$(( $(date +%s) - DAEMON_ST_T0 ))" "$([ "$be$fe" = greengreen ] && echo 0 || echo 1)"
  printf '%s\n' "$key" >> "$SPEC_DONE"
  return 0
}
speculate_one() {
  [ "${OPENWOP_DAEMON_SPECULATE:-first}" != off ] || return 1
  command -v gh >/dev/null 2>&1 || return 1
  local name pairs plan main depth k=0 spec="" line key n pr oid be fe failed tree
  name="${OPENWOP_DAEMON_REPO_NAME:-$(basename "$MAIN_CHECKOUT")}"
  pairs="$(speculate_pairs)" || return 1
  [ -n "$pairs" ] || return 1
  # The drain trains a release / land-alone PR by itself (train-compose.sh); prove
  # the same composition. A failed listing proves nothing rather than a wrong tree.
  TRAIN_SOLO="$(cd "$MAIN_CHECKOUT" && train_solo_prs main 2>/dev/null)" || return 1
  plan="$(speculate_plan "$name" "$pairs")" || return 1
  [ -n "$plan" ] || return 1
  fetch_origin || true
  main="$(git -C "$MAIN_CHECKOUT" rev-parse origin/main)"
  depth="${OPENWOP_DAEMON_SPECULATE_DEPTH:-2}"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    # Only "n:oid n:oid …" is a batch. Anything else is a bug upstream of here (a log
    # line leaking into the plan, review of #6689): say so instead of proving nothing.
    [[ "$line" =~ ^[0-9]+:[0-9a-f]{7,}( [0-9]+:[0-9a-f]{7,})*$ ]] || { say "speculate: not a batch, ignored: $line"; continue; }
    k=$((k + 1)); [ "$k" -le "$depth" ] || break
    spec="${spec:+$spec }$line"
    key="$main ${spec// /,}"
    grep -qxF "$key" "$SPEC_DONE" 2>/dev/null && continue
    n="$(grep -cxF "$key" "$SPEC_ATTEMPTS" 2>/dev/null || true)"
    [ "${n:-0}" -ge 3 ] && continue
    for pr in $spec; do
      git -C "$MAIN_CHECKOUT" cat-file -e "${pr#*:}^{commit}" 2>/dev/null \
        || git -C "$MAIN_CHECKOUT" fetch -q origin "${pr#*:}" 2>/dev/null \
        || git -C "$MAIN_CHECKOUT" fetch -q origin "pull/${pr%%:*}/head" 2>/dev/null || { say "speculation: cannot fetch #${pr%%:*} (${pr#*:}) — skipping this composition"; continue 2; }
    done
    if prove_via_slot; then
      # ADR 1237 P4 / user decision 2026-12-08: the slot, as class prove.
      local rc=0
      bash "$ROOT/scripts/heavy.sh" --class prove "tracegate-daemon:prove" -- \
        /bin/bash "$ROOT/scripts/tracegate-daemon.sh" prove-composition "$main" "$k" "$spec" "$key" || rc=$?
      case "$rc" in
        0) ;;
        75) say "prove: no heavy slot within the prove class's max wait — the next tick re-plans" ;;
        *) say "prove: the proving step exited $rc" ;;
      esac
      return 0
    fi
    speculate_prove "$main" "$k" "$spec" "$key" || return 1
    return 0
  done <<< "$plan"
  return 1
}

BROKER_MAIN="$ROOT/scripts/vendor/tracegate-ci/src/broker/main.mjs"
tick() {
  take_lock || { say "another daemon tick is running — skipping"; return 0; }
  # ADR 1237, the remote prover: a consumer takes the other machines' proofs first
  # (I/O only, so even a busy tick does it). Role local: nothing.
  node "$ROOT/scripts/tracegate.mjs" remote-import 2>&1 | logpipe || true
  if gate_live; then say "a gate is live — skipping this tick"; return 0; fi
  if busy; then
    # Busy with a suite or load, not a gate: the prove step may still queue in the
    # heavy slot as class prove, which orders it against the holder and the waiters.
    if [ "${OPENWOP_DAEMON_SPECULATE:-first}" != off ] && prove_via_slot; then
      say "machine busy (a suite or high load) — this tick only proves, queued in the heavy slot as class prove"
      export OPENWOP_DAEMON_PROVE_ONLY=1
    else
      say "machine busy (a gate, suite or high load) — skipping this tick"; return 0
    fi
  fi
  if [ "${OPENWOP_DAEMON_YIELD:-broker}" = broker ] && broker_stale; then
    say "the broker server runs other broker code ($BROKER_STALE_WHY) — its yield is not trusted; running this tick with the script's own yielding"
    DAEMON_YIELD=legacy tick_work; return 0
  fi
  # ADR 0974 P2: the work runs under a preemptible broker lease (see the header).
  if [ "${OPENWOP_DAEMON_YIELD:-broker}" = broker ] && [ "${OPENWOP_BROKER_OBSERVE:-on}" != off ] && [ -f "$BROKER_MAIN" ]; then
    local rc=0
    ( cd "$ROOT" && TRACEGATE_HOST="${OPENWOP_TRACEGATE_HOST:-}" exec node "$BROKER_MAIN" lease --quiet --class daemon --tokens 2 --deadline-min 2 --label "daemon tick" \
        -- /bin/bash "$ROOT/scripts/tracegate-daemon.sh" tick-work ) || rc=$?
    case "$rc" in
      0) ;;
      # 75: preempted mid-run, or held past --deadline-min because a gate registered first.
      75) say "the broker asked this tick to yield (a gate, train, deploy or measurement registered, or memory pressure) — stopped" ;;
      2) say "no broker lease (unreachable or refused) — running this tick with the script's own yielding"; DAEMON_YIELD=legacy tick_work ;;
      *) say "tick work exited $rc" ;;
    esac
    return 0
  fi
  DAEMON_YIELD=legacy tick_work
}
# The tick's work. Under a lease, `tick-work` runs it in a fresh process (its own
# process group, which the broker's wrapper stops as a whole on preemption).
tick_work() {
  local hour last now
  hour="$(date +%H)"; now="$(date +%s)"; last="$(cat "$LEDGER/nightly.last" 2>/dev/null || echo 0)"
  if [ "${OPENWOP_DAEMON_PROVE_ONLY:-}" = 1 ]; then
    speculate_one || say "nothing to prove"
  elif [ "$((10#$hour))" -ge 1 ] && [ "$((10#$hour))" -le 5 ] && [ $((now - last)) -ge 72000 ]; then
    nightly
  elif [ "$((10#$hour))" -ge 1 ] && [ "$((10#$hour))" -le 5 ] && package_record_due; then
    package_record || pregate_one || say "nothing to pre-gate"
  elif [ "${OPENWOP_DAEMON_SPECULATE:-first}" = first ]; then
    speculate_one || pregate_one || say "nothing to prove or pre-gate"
  else
    pregate_one || speculate_one || say "nothing to pre-gate or prove"
  fi
  if [ -f "$LEDGER/config.json" ] && node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sync?0:1)' "$LEDGER/config.json" 2>/dev/null; then
    node "$ROOT/scripts/tracegate.mjs" sync >> "$LOG" 2>&1 || say "sync failed"
  fi
  # ADR 1237, the remote prover: a prover publishes what it proved. Role local: nothing.
  node "$ROOT/scripts/tracegate.mjs" remote-publish 2>&1 | logpipe || true
}

# XML text: a bare `&` or `<` makes the plist invalid (plutil -lint fails; launchd
# tolerated it, which hid the bug). The command string has `&&` in it.
xml_escape() { local v="$1"; v="${v//&/&amp;}"; v="${v//</&lt;}"; v="${v//>/&gt;}"; printf '%s' "$v"; }
# PLIST_ENV holds "KEY=VALUE" lines, added after PATH and HOME.
PLIST_ENV=""
plist_env_add() {
  local kv="$1" k="${1%%=*}"
  [[ "$kv" == *=* && "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "install: --env wants KEY=VALUE, got '$kv'" >&2; return 2; }
  case "$k" in PATH|HOME) echo "install: $k is always the installer's own; not settable with --env" >&2; return 2 ;; esac
  PLIST_ENV="$(printf '%s\n' "$PLIST_ENV" | grep -v "^$k=" || true)"
  PLIST_ENV="${PLIST_ENV:+$PLIST_ENV
}$kv"
}
# write_plist <path> <command> — the LaunchAgent, with exactly ONE EnvironmentVariables
# dict. 2026-12-08: a hand-added SECOND dict (OPENWOP_RELEASE_BUS_HOST) made launchd
# drop the first, so ticks ran with launchd's default PATH (no node) and no HOME.
write_plist() {
  local out="$1" cmd="$2" env kv
  env="<key>PATH</key><string>$(xml_escape "$PATH")</string><key>HOME</key><string>$(xml_escape "$HOME")</string>"
  while IFS= read -r kv; do
    [ -n "$kv" ] || continue
    env="$env<key>${kv%%=*}</key><string>$(xml_escape "${kv#*=}")</string>"
  done <<< "$PLIST_ENV"
  cat > "$out" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$(xml_escape "$LABEL")</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string><string>$(xml_escape "$cmd")</string></array>
  <key>StartInterval</key><integer>1200</integer>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>EnvironmentVariables</key><dict>$env</dict>
  <key>StandardOutPath</key><string>$(xml_escape "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$LOG")</string>
</dict></plist>
PL
}
tick_command() {
  # The tools worktree is fast-forwarded to origin/main BEFORE bash reads the
  # script, so the daemon always runs the merged version of itself.
  # A failed fetch must not skip the tick: it runs the last fetched version.
  printf '%s' "cd '$TOOLS' && { GIT_TERMINAL_PROMPT=0 git fetch -q origin 2>/dev/null || echo \"\$(date -u +%Y-%m-%dT%H:%M:%SZ) tools fetch failed (credentials unavailable under launchd, or offline) — this tick runs the last fetched version\"; } && git checkout -q --detach origin/main && OPENWOP_TRACEGATE_STDOUT_IS_LOG=1 exec /bin/bash '$TOOLS/scripts/tracegate-daemon.sh' tick"
}
# ── Linux (and WSL2): a systemd --user timer, else a crontab line ─────────────
# The same tick as the LaunchAgent: a generated wrapper ($TICK_WRAPPER) carries the
# environment (PATH, HOME, each --env) and sends its output to the log, so neither
# systemd's nor cron's quoting has to hold the tick command. Overridable for tests:
# OPENWOP_DAEMON_OS, _SYSTEMCTL, _LOGINCTL, _CRONTAB, _SYSTEMD_DIR, _PID1_COMM, and
# OPENWOP_DAEMON_INIT=systemd|cron (default auto).
DAEMON_OS="${OPENWOP_DAEMON_OS:-$(uname)}"
SYSTEMCTL="${OPENWOP_DAEMON_SYSTEMCTL:-systemctl}"
LOGINCTL="${OPENWOP_DAEMON_LOGINCTL:-loginctl}"
CRONTAB="${OPENWOP_DAEMON_CRONTAB:-crontab}"
SYSTEMD_DIR="${OPENWOP_DAEMON_SYSTEMD_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
TICK_WRAPPER="$LEDGER/daemon-tick.sh"
CRON_MARK="# $LABEL"

# write_tick_wrapper <path> <command> — every value %q-quoted, so any PATH survives.
write_tick_wrapper() {
  local out="$1" cmd="$2" kv
  {
    echo '#!/bin/bash'
    echo "# Generated by scripts/tracegate-daemon.sh install ($(date -u +%Y-%m-%dT%H:%M:%SZ)). Reinstall to change it."
    printf 'export PATH=%q HOME=%q\n' "$PATH" "$HOME"
    while IFS= read -r kv; do [ -n "$kv" ] && printf 'export %s=%q\n' "${kv%%=*}" "${kv#*=}"; done <<< "$PLIST_ENV"
    printf 'exec >>%q 2>&1\n' "$LOG"
    printf 'exec /bin/bash -c %q\n' "$cmd"
  } > "$out"
  chmod 755 "$out"
}
# systemd unit-file quoting: \ and " escaped inside "…", % and $ doubled.
systemd_quote() { local v="$1"; v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//%/%%}"; v="${v//\$/\$\$}"; printf '"%s"' "$v"; }
write_systemd_units() { # <dir> <wrapper>
  local dir="$1" w="$2"
  mkdir -p "$dir"
  cat > "$dir/$LABEL.service" <<UNIT
[Unit]
Description=OpenWOP Tracegate daemon tick (scripts/tracegate-daemon.sh)

[Service]
Type=oneshot
ExecStart=/bin/bash $(systemd_quote "$w")
Nice=10
IOSchedulingClass=idle
UNIT
  cat > "$dir/$LABEL.timer" <<UNIT
[Unit]
Description=OpenWOP Tracegate daemon tick every 20 min

[Timer]
OnBootSec=5min
OnUnitActiveSec=20min
Unit=$LABEL.service

[Install]
WantedBy=timers.target
UNIT
}
# linux_init — systemd | cron | none:<why>
linux_init() {
  case "${OPENWOP_DAEMON_INIT:-auto}" in systemd|cron) echo "$OPENWOP_DAEMON_INIT"; return ;; auto) ;; *) echo "none:OPENWOP_DAEMON_INIT must be systemd, cron or auto"; return ;; esac
  local pid1="${OPENWOP_DAEMON_PID1_COMM:-$(cat /proc/1/comm 2>/dev/null || echo unknown)}"
  if [ "$pid1" != systemd ]; then echo "none:systemd is not PID 1 here (PID 1 is '$pid1')"; return; fi
  if "$SYSTEMCTL" --user show-environment >/dev/null 2>&1; then echo systemd
  elif command -v "$CRONTAB" >/dev/null 2>&1; then echo cron
  else echo "none:systemd is PID 1 but this user has no systemd --user manager, and there is no crontab"; fi
}
install_linux() {
  local init; init="$(linux_init)"
  case "$init" in
    none:*)
      cat >&2 <<HINT
install: ${init#none:}, so nothing would run the tick. Nothing was installed.
  On WSL2, turn systemd on: add to /etc/wsl.conf
      [boot]
      systemd=true
  then run \`wsl.exe --shutdown\` from Windows, reopen the shell and install again.
  If cron runs here instead: OPENWOP_DAEMON_INIT=cron scripts/tracegate-daemon.sh install
HINT
      exit 2 ;;
  esac
  fetch_origin || true
  [ -d "$TOOLS" ] || git -C "$MAIN_CHECKOUT" worktree add -q --detach "$TOOLS" origin/main
  write_tick_wrapper "$TICK_WRAPPER" "$(tick_command)"
  if [ "$init" = systemd ]; then
    write_systemd_units "$SYSTEMD_DIR" "$TICK_WRAPPER"
    if command -v systemd-analyze >/dev/null 2>&1; then
      systemd-analyze --user verify "$SYSTEMD_DIR/$LABEL.service" "$SYSTEMD_DIR/$LABEL.timer" \
        || { echo "install: the generated units do not verify (systemd-analyze): $SYSTEMD_DIR" >&2; exit 1; }
    fi
    "$SYSTEMCTL" --user daemon-reload && "$SYSTEMCTL" --user enable --now "$LABEL.timer" \
      || { echo "install: systemctl --user could not enable $LABEL.timer" >&2; exit 1; }
    echo "installed $LABEL: systemd --user timer, tick every 20 min from $TOOLS; log $LOG"
    if [ "$("$LOGINCTL" show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
      echo "note: lingering is off for $(id -un), so the timer runs only while you are logged in."
      echo "      To keep it running: sudo loginctl enable-linger $(id -un)"
    fi
  else
    local line; line="*/20 * * * * nice -n 10 /bin/bash $(printf '%q' "$TICK_WRAPPER" | sed 's/%/\\%/g') $CRON_MARK"
    { "$CRONTAB" -l 2>/dev/null | grep -vF "$CRON_MARK"; echo "$line"; } | "$CRONTAB" - \
      || { echo "install: crontab could not be written" >&2; exit 1; }
    echo "installed $LABEL: crontab line, tick every 20 min from $TOOLS; log $LOG (cron must be running)"
  fi
}
uninstall_linux() {
  "$SYSTEMCTL" --user disable --now "$LABEL.timer" >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR/$LABEL.service" "$SYSTEMD_DIR/$LABEL.timer"
  "$SYSTEMCTL" --user daemon-reload >/dev/null 2>&1 || true
  if command -v "$CRONTAB" >/dev/null 2>&1 && "$CRONTAB" -l 2>/dev/null | grep -qF "$CRON_MARK"; then
    "$CRONTAB" -l 2>/dev/null | grep -vF "$CRON_MARK" | "$CRONTAB" -
  fi
  rm -f "$TICK_WRAPPER"
}
status_linux() {
  if "$SYSTEMCTL" --user is-enabled "$LABEL.timer" >/dev/null 2>&1; then echo "agent: installed (systemd --user timer $SYSTEMD_DIR/$LABEL.timer)"
  elif command -v "$CRONTAB" >/dev/null 2>&1 && "$CRONTAB" -l 2>/dev/null | grep -qF "$CRON_MARK"; then echo "agent: installed (crontab line)"
  else echo "agent: not installed"; fi
}

install_agent() {
  [ -n "${OPENWOP_RELEASE_BUS_HOST:-}" ] && plist_env_add "OPENWOP_RELEASE_BUS_HOST=$OPENWOP_RELEASE_BUS_HOST"
  while [ $# -gt 0 ]; do
    case "$1" in
      --env) [ $# -ge 2 ] || { echo "install: --env needs KEY=VALUE" >&2; exit 2; }; plist_env_add "$2" || exit 2; shift 2 ;;
      --env=*) plist_env_add "${1#--env=}" || exit 2; shift ;;
      *) echo "install: unknown argument $1" >&2; exit 2 ;;
    esac
  done
  case "$DAEMON_OS" in
    Darwin) ;;
    Linux) install_linux; return ;;
    *) echo "install: LaunchAgents (macOS) or systemd/cron (Linux, WSL2) only; this is $DAEMON_OS" >&2; exit 2 ;;
  esac
  fetch_origin || true
  [ -d "$TOOLS" ] || git -C "$MAIN_CHECKOUT" worktree add -q --detach "$TOOLS" origin/main
  mkdir -p "$(dirname "$PLIST")"
  write_plist "$PLIST" "$(tick_command)"
  plutil -lint "$PLIST" >/dev/null || { echo "install: the generated plist does not lint: $PLIST" >&2; exit 1; }
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "installed $LABEL: tick every 20 min from $TOOLS; log $LOG"
}
uninstall_agent() {
  if [ "$DAEMON_OS" = Linux ]; then uninstall_linux; echo "uninstalled $LABEL (worktrees $TOOLS and $WORK are left; remove them with git worktree remove, then npm run packs:prune)"; return; fi
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "uninstalled $LABEL (worktrees $TOOLS and $WORK are left; remove them with git worktree remove, then npm run packs:prune)"
}
status() {
  if [ "$DAEMON_OS" = Linux ]; then status_linux
  elif launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then echo "agent: installed ($PLIST)"; else echo "agent: not installed"; fi
  echo "last nightly: $( [ -f "$LEDGER/nightly.last" ] && epoch_date "$(cat "$LEDGER/nightly.last")" || echo never)"
  echo "pre-gated heads: $( [ -f "$DONE" ] && wc -l < "$DONE" | tr -d ' ' || echo 0)"
  [ -f "$VERDICTS" ] && echo "pre-gate verdicts: $(cut -f5 "$VERDICTS" | sort | uniq -c | awk '{printf "%s %s  ", $2, $1}')(scripts/train-ready.mjs)"
  [ -f "$LOG" ] && { echo "--- last log lines"; tail -8 "$LOG"; }
  node "$ROOT/scripts/tracegate.mjs" status
}

# Tests source the functions without running a command (test-tracegate-package-shadow.sh).
if [ "${OPENWOP_DAEMON_SOURCE_ONLY:-}" = 1 ]; then return 0 2>/dev/null || exit 0; fi
case "${1:-}" in
  tick) tick ;;
  # Internal: started by `tick` under the broker lease; the parent holds the lock.
  tick-work)
    DAEMON_YIELD=broker; CUR_RUN=""
    trap 'say "stopped by the broker (SIGTERM)"; [ -n "$CUR_RUN" ] && rm -rf "$CUR_RUN"; exit 143' TERM
    tick_work ;;
  # Internal: speculate_one runs this through `heavy.sh --class prove`.
  prove-composition)
    DAEMON_YIELD=broker; CUR_RUN=""; export OPENWOP_DAEMON_PROVING=1
    trap 'say "prove stopped (SIGTERM)"; [ -n "$CUR_RUN" ] && rm -rf "$CUR_RUN"; exit 143' TERM
    shift; speculate_prove "$@" ;;
  nightly) take_lock || { echo "a daemon tick is running"; exit 1; }; busy && { echo "machine busy — try later"; exit 1; }; nightly ;;
  install) shift; install_agent "$@" ;;
  uninstall) uninstall_agent ;;
  status) status ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
