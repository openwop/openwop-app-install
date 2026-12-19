# shellcheck shell=bash
# ADR 1237 P2 — the warm-pool verdict A/B, as ci.sh runs it after the FULL
# (cold) backend lane. Sourced by scripts/ci.sh; driven directly by
# backend/typescript/test/adr1237-proofline-ab.test.ts.
#
# proofline_ab_lane <lane dir> <ab dir> <exclude list> <log tsv> <head> [<only list>]
#   <ab dir>/cold.jsonl   the cold lane's verdicts (test/setup/verdictReporter.ts)
#   <exclude list>        the files the cold PARALLEL run excluded (the serial and
#                         non-blocking lanes); the warm pass excludes the same, and
#                         the comparison exempts them
#   <only list>           optional: run the warm pass on just these files and
#                         compare just them (ci.sh passes the cold-FAILED files
#                         on a cold red; an empty list skips the pass)
# Runs the same lane WARM, then compares. Returns non-zero (a P0) when:
#   - a file's verdict differs (cold red + warm green = the warm pool hiding a
#     failure; cold green + warm red = a leak);
#   - a file judged cold has no warm verdict (the warm pass never ran it);
#   - the warm pass exited non-zero with no failing file the comparison judges
#     (a crashed pool, or unhandled errors outside any file).
# It runs whether the cold lane passed or failed: a cold red is exactly when a
# warm green would be the dangerous difference. On a cold red it runs only the
# cold-failed files (ci.sh), so a red gate pays seconds, not a second full suite.
# OPENWOP_PROOFLINE_AB=report (THE DEFAULT since 2026-12-09, user decision B) prints
# and logs every P0 to ab-diffs.tsv and returns 0, so the warm pool can never fail a
# gate; =on makes a P0 fail it (to be restored once a FULL warm lane is clean);
# =off skips the pass. The warm pass opts into the pool (OPENWOP_VITEST_POOL=warm):
# cold is the default everywhere else.
# OPENWOP_PROOFLINE_AB_WARM_CMD replaces `npm run test` (the self-test's stub).
PROOFLINE_AB_MJS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/proofline-ab.mjs"

proofline_ab_lane() {
  local lane="$1" dir="$2" excl="$3" log="$4" head="$5" only="${6:-}" ab_rc=0 cmp=0
  local mode="${OPENWOP_PROOFLINE_AB:-report}"
  local -a files=() scope=()
  if [ "$mode" = off ]; then echo "proofline A/B: skipped (OPENWOP_PROOFLINE_AB=off)"; return 0; fi
  if [ -n "$only" ]; then
    while IFS= read -r f; do [ -z "$f" ] || files+=("$f"); done < "$only"
    if [ "${#files[@]}" -eq 0 ]; then echo "proofline A/B: no cold-failed file to re-run warm — skipped"; return 0; fi
    echo "proofline A/B: warm pass over the ${#files[@]} cold-failed file(s) only"
    scope=(--only "$only")
  fi
  rm -f "$dir/warm.jsonl"
  # shellcheck disable=SC2086 # the override is a command line
  ( cd "$lane" && OPENWOP_VITEST_POOL=warm OPENWOP_VITEST_EXCLUDE_LIST="$excl" OPENWOP_SKIP_TESTCONTAINERS=1 \
      OPENWOP_VITEST_VERDICTS="$dir/warm.jsonl" ${OPENWOP_PROOFLINE_AB_WARM_CMD:-npm run test --} ${files[@]+"${files[@]}"} >"$dir/warm.log" 2>&1 ) || ab_rc=$?
  echo "warm pass: exit $ab_rc ($(grep -E 'Test Files' "$dir/warm.log" 2>/dev/null | tail -1 | sed 's/^ *//'))"
  # The comparer also judges the warm exit code: non-zero with no failing file
  # it compares is a crash (proofline-ab.mjs warmExitUnexplained).
  [ "$mode" = report ] && echo "proofline A/B: report mode — P0s are printed and logged, never fail the gate (OPENWOP_PROOFLINE_AB=on to enforce)"
  OPENWOP_PROOFLINE_AB="$mode" node "$PROOFLINE_AB_MJS" --cold "$dir/cold.jsonl" --warm "$dir/warm.jsonl" --exclude-list "$excl" ${scope[@]+"${scope[@]}"} --warm-exit "$ab_rc" --log "$log" --head "$head" || cmp=$?
  [ "$cmp" -eq 0 ] || echo "warm pass log kept at $dir/warm.log"
  return "$cmp"
}
