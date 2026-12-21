# shellcheck shell=bash
# ADR 1253 P0 — per-stage timing for the gate.
#
# Sourced by scripts/ci.sh. Every step, background lane, join and the run as a
# whole appends one row to <git-common-dir>/stage-times-<host>.tsv, which every
# worktree of this checkout shares. `node scripts/stage-times.mjs` summarises it.
#
# It is a log, never a gate input: every write is best-effort and nothing here
# can fail the caller.
#
# Columns: at, run, head, mode (full|quick), kind, name, start_s, secs, rc
#   head  12 hex of HEAD, with `+dirty` when the working tree had changes at start
#   kind  step        a step that ran in line
#         lane:<n>    a step that ran inside background lane <n>
#         lane-total  one background lane, start to end
#         join        how long the gate waited for a lane at its join
#         wait        entry to first step: the heavy-slot queue plus the preflight wait
#         run-total   first step to exit
#
# The caller sets ROOT, CI_T0 (epoch seconds at first step) and QUICK (0|1).
#
# scripts/tracegate-daemon.sh sources it too, for its own rows (mode `prove` for a
# speculative proof, `nightly` for the nightly full run; kinds lane-total, files and
# run-total). Since 2026-12-19 those runs are where the full suites run: landings
# go through ci:quick, so no full gate writes rows (ADR 1253 P0 status note).

STAGE_TIMES_FILE=/dev/null
_st_dir="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [ -n "$_st_dir" ] && [ -d "$_st_dir" ]; then
  STAGE_TIMES_FILE="$_st_dir/stage-times-$(hostname -s 2>/dev/null || echo host).tsv"
fi
STAGE_TIMES_RUN="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STAGE_TIMES_HEAD="$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
# A dirty tree is not the tree HEAD names: mark it, so nothing keys a verdict on it.
if [ "$STAGE_TIMES_HEAD" != unknown ] && [ -n "$(GIT_OPTIONAL_LOCKS=0 git -C "$ROOT" status --porcelain 2>/dev/null || echo unknown)" ]; then STAGE_TIMES_HEAD="$STAGE_TIMES_HEAD+dirty"; fi
STAGE_SCOPE=step
STAGE_NAME=""
STAGE_T=0

stage_row_as() { # stage_row_as <run> <head> <mode> <kind> <name> <start_s> <secs> <rc>
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" \
    "$4" "$(printf '%s' "$5" | tr '\t\n' '  ')" "$6" "$7" "$8" \
    >> "$STAGE_TIMES_FILE" 2>/dev/null || true
}
stage_row() { # stage_row <kind> <name> <start_s> <secs> <rc>
  local mode=full
  [ "${QUICK:-0}" != 1 ] || mode=quick
  stage_row_as "$STAGE_TIMES_RUN" "$STAGE_TIMES_HEAD" "$mode" "$1" "$2" "$3" "$4" "$5"
}
stage_open() { # stage_open <name> — closes the step before it
  stage_close 0
  STAGE_NAME="$*"
  STAGE_T=$(date +%s)
}
stage_close() { # stage_close [rc] — writes the open step's row, if one is open
  [ -n "$STAGE_NAME" ] || return 0
  stage_row "$STAGE_SCOPE" "$STAGE_NAME" "$(( STAGE_T - CI_T0 ))" "$(( $(date +%s) - STAGE_T ))" "${1:-0}"
  STAGE_NAME=""
}
stage_lane_enter() { # stage_lane_enter <lane> — first thing inside a lane's subshell
  STAGE_SCOPE="lane:$1"
  STAGE_NAME=""   # the parent's open step is the parent's to close
}
