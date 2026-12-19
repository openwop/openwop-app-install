#!/usr/bin/env bash
# P2: the spike config builds its own projects on the plain (cold) base config,
# so the real config's warm/cold projects are switched off here (OPENWOP_VITEST_POOL=cold).
# ADR 1237 E2 — run one sample cold (isolate: true, today) or warm (isolate: false
# + warmReset.ts, module-swapping files in a cold project) and keep the per-file
# timings, RSS and log.
#   bash test/proofline/e2-measure.sh <cold|warm> <sample-file> <out-prefix> [workers] [extra vitest args…]
# Run from backend/typescript. Anything over ~50 files goes through heavy.sh.
set -euo pipefail
mode=$1 sample=$2 out=$3 workers=${4:-4}; shift 4 || shift $#
warm=0; [ "$mode" = warm ] && warm=1
rm -f "$out".timings "$out".rss "$out".log
start=$(date +%s)
set +e
env OPENWOP_VITEST_NO_WAIT=1 PROOFLINE_WARM=$warm PROOFLINE_FILES="$sample" \
  PROOFLINE_TIMINGS="$out".timings PROOFLINE_RSS="$out".rss \
  OPENWOP_VITEST_POOL=cold node node_modules/vitest/vitest.mjs run --config test/proofline/vitest.proofline.config.ts \
  --maxWorkers="$workers" "$@" $(cat "$sample") > "$out".log 2>&1
rc=$?
set -e
echo "mode=$mode rc=$rc wall_s=$(( $(date +%s) - start )) load=\"$(uptime | sed 's/.*averages: //')\"" | tee "$out".summary
grep -E "Test Files|Tests  |Duration" "$out".log | tee -a "$out".summary
