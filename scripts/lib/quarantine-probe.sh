#!/usr/bin/env bash
# ADR 1231 P3 — the nightly LOW-RESOURCE probe: find load-sensitive test files
# before they red a train.
#
# Runs the whole backend suite (the quarantine and the hand list INCLUDED: they
# need clean full-load runs to leave) at full worker width, but STARVED of CPU:
# macOS `taskpolicy -b` (background QoS, clamped to the efficiency cores) or
# `nice -n 19` elsewhere. Uber runs periodic main-branch jobs "with deliberately
# limited resources" for exactly this; Silva et al. (arXiv 2310.12132) found CPU
# starvation the dominant cause of JS flakiness. A file that fails here and then
# passes alone is recorded `flaky` (source `probe`); every watched file that
# passes is recorded `clean`. `scripts/lib/quarantine.mjs` turns that into the
# quarantine set. The probe never fails anything and never touches the gate's
# ledger of verdicts: no footprints are ingested, nothing is triaged.
#
# Usage (from a checkout of origin/main — a detached worktree is best):
#   bash scripts/lib/quarantine-probe.sh [--workers N] [--no-starve] [--no-heavy] [--max-batches N]
#     --workers N      vitest workers (default: the core count; fewer = a gentler probe)
#     --no-starve      run at normal priority (a plain full run)
#     --no-heavy       do not take the machine's heavy slot (scripts/heavy.sh)
#     --max-batches N  re-check at most N batches of 10 failing files alone (default 5)
#
# Scheduling is NOT installed by this script (no launchd job): run it from the
# nightly driver of your choice, e.g. `bash scripts/lib/quarantine-probe.sh`
# at 02:00 local. OPENWOP_QUARANTINE=off makes it a no-op.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORKERS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
STARVE=1 HEAVY=1 MAXB=5
while [ $# -gt 0 ]; do
  case "$1" in
    --workers) WORKERS="$2"; shift 2 ;;
    --no-starve) STARVE=0; shift ;;
    --no-heavy) HEAVY=0; shift ;;
    --max-batches) MAXB="$2"; shift 2 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "quarantine-probe: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ "${OPENWOP_QUARANTINE:-on}" = off ] && { echo "quarantine-probe: OPENWOP_QUARANTINE=off — nothing to do."; exit 0; }
case "$WORKERS" in ''|*[!0-9]*|0) echo "quarantine-probe: --workers must be a positive integer" >&2; exit 2 ;; esac

if [ "$HEAVY" = 1 ] && [ -z "${OPENWOP_HEAVY_HELD:-}" ] && [ -f "$ROOT/scripts/heavy.sh" ]; then
  exec bash "$ROOT/scripts/heavy.sh" "quarantine-probe:$(basename "$ROOT")" -- bash "$0" --workers "$WORKERS" --max-batches "$MAXB" $([ "$STARVE" = 1 ] || echo --no-starve) --no-heavy
fi

HEAD="$(git -C "$ROOT" rev-parse HEAD)"
# ADR 1231 round 3: the starting fingerprint (quarantine.mjs evidenceTree reads it).
export OPENWOP_QUARANTINE_START_HEAD="$HEAD"
if q_dirty="$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null)" && [ -z "$q_dirty" ]; then export OPENWOP_QUARANTINE_START_CLEAN=1; else export OPENWOP_QUARANTINE_START_CLEAN=0; fi
RUN="$(mktemp -d "${TMPDIR:-/tmp}/owp-quarantine-probe.XXXXXX")"
trap 'rm -rf "$RUN"' EXIT
STARVE_CMD=()
if [ "$STARVE" = 1 ]; then
  if command -v taskpolicy >/dev/null 2>&1; then STARVE_CMD=(taskpolicy -b); else STARVE_CMD=(nice -n 19); fi
fi
echo "quarantine-probe: backend suite at ${HEAD:0:12}, $WORKERS worker(s)${STARVE_CMD[*]:+, starved via ${STARVE_CMD[*]}}"
T0=$(date +%s); rc=0
( cd "$ROOT/backend/typescript" && OPENWOP_SKIP_TESTCONTAINERS=1 OPENWOP_VITEST_NO_WAIT=1 VITEST_MAX_WORKERS="$WORKERS" \
    ${STARVE_CMD[@]+"${STARVE_CMD[@]}"} node node_modules/vitest/vitest.mjs run --maxWorkers="$WORKERS" \
    --reporter=default --reporter=json --outputFile.json="$RUN/results.json" ) > "$RUN/vitest.log" 2>&1 || rc=$?
echo "quarantine-probe: suite exit $rc after $(( $(date +%s) - T0 )) s"
[ -f "$RUN/results.json" ] || { echo "quarantine-probe: no results.json — nothing recorded. Tail of the log:"; tail -20 "$RUN/vitest.log"; exit 0; }

# Record clean outcomes for watched files; split the failures into recheck batches.
BATCHES=()
while IFS= read -r d; do [ -n "$d" ] && BATCHES+=("$d"); done < <(node "$ROOT/scripts/lib/quarantine.mjs" probe-ingest --lane backend --run "$RUN" --head "${HEAD:0:12}")
echo "quarantine-probe: ${#BATCHES[@]} batch(es) of failing files to re-check alone (at most $MAXB)"
n=0
for d in ${BATCHES[@]+"${BATCHES[@]}"}; do
  [ "$n" -lt "$MAXB" ] || { echo "quarantine-probe: batch cap reached; the rest stay unchecked"; break; }
  # The gate's own bounded solo re-check; OPENWOP_QUARANTINE_SOURCE=probe marks its outcomes.
  OPENWOP_QUARANTINE_SOURCE=probe node "$ROOT/scripts/tracegate.mjs" red recheck --lane backend --run "$d" --dir backend/typescript || true
  n=$((n + 1))
done
node "$ROOT/scripts/lib/quarantine.mjs" status
exit 0
