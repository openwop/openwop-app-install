#!/usr/bin/env bash
# Behaviour test for ADR 1252 D5: after a red backend suite the gate still runs the
# frontend suite and prints its result (the block in scripts/ci.sh between
# `# >>> keep-going suites` and `# <<< keep-going suites`). It runs ci.sh's OWN code,
# extracted, against a stub vitest, and pins:
#   1. a passing frontend suite is run, in frontend/react, and reported PASSED;
#   2. a failing one is reported FAILED with its FAIL lines, and the function still
#      returns 0, so the caller exits with the backend's code;
#   3. OPENWOP_CI_SUITES_KEEP_GOING=0 runs nothing;
#   4. ci.sh calls it on the backend-red path, before that path exits.
# Offline; runs in well under a second.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CI="$ROOT/scripts/ci.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-suites-keep-going.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fails=0
ok() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1" >&2; fails=$((fails + 1)); }

BLOCK="$(sed -n '/^# >>> keep-going suites/,/^# <<< keep-going suites/p' "$CI")"
grep -q '^frontend_after_backend_red()' <<<"$BLOCK" || { echo "test-ci-suites-keep-going: the block is gone from ci.sh" >&2; exit 1; }
printf '%s\n' "$BLOCK" > "$T/block.sh"
mkdir -p "$T/frontend/react/node_modules/vitest"

run_case() { # run_case <stub exit code> [VAR=value…] → output in $T/out, exit in $T/rc
  local code="$1"; shift
  {
    echo "import { writeFileSync } from 'node:fs'; writeFileSync('$T/ran', process.cwd());"
    [ "$code" -ne 0 ] && echo "console.log('\\u001b[41m FAIL \\u001b[49m src/a.test.ts > breaks');"
    echo "console.log(' Test Files  $code failed | 9 passed (10)');"
    echo "process.exit($code);"
  } > "$T/frontend/react/node_modules/vitest/vitest.mjs"
  {
    echo 'set -euo pipefail'
    echo "ROOT='$T'"
    echo 'step() { echo "STEP $*"; }'
    echo ". '$T/block.sh'"
    echo 'frontend_after_backend_red'
    echo 'echo "returned $?"'
  } > "$T/case.sh"
  rm -f "$T/ran"
  set +e; env "$@" bash "$T/case.sh" > "$T/out" 2>&1; echo $? > "$T/rc"; set -e
}

run_case 0
if grep -q 'STEP frontend: vitest, run anyway' "$T/out" && grep -q 'PASSED' "$T/out" && grep -q '^returned 0' "$T/out" \
   && [ "$(cat "$T/ran" 2>/dev/null)" = "$(cd "$T/frontend/react" && pwd -P)" ]; then
  ok "a passing frontend suite runs in frontend/react and reads PASSED"
else bad "pass case"; cat "$T/out" >&2; fi

run_case 1
if grep -q 'FAILED (exit 1)' "$T/out" && grep -q 'FAIL  src/a.test.ts' "$T/out" && grep -q '^returned 0' "$T/out" && [ "$(cat "$T/rc")" = 0 ]; then
  ok "a failing one reads FAILED with its FAIL lines, and the caller keeps the backend's exit"
else bad "fail case"; cat "$T/out" >&2; fi

run_case 1 OPENWOP_CI_SUITES_KEEP_GOING=0
if ! grep -q 'STEP' "$T/out" && [ ! -e "$T/ran" ] && grep -q '^returned 0' "$T/out"; then
  ok "OPENWOP_CI_SUITES_KEEP_GOING=0 runs nothing"
else bad "off case"; cat "$T/out" >&2; fi

if grep -E '^\[ "\$be_rc" -eq 0 \] \|\|' "$CI" | grep -q 'frontend_after_backend_red;.*backend vitest FAILED.*exit "\$be_rc"'; then
  ok "ci.sh calls it on the backend-red path, before that path exits"
else bad "the backend-red path no longer calls it"; fi

if [ "$fails" -eq 0 ]; then echo "test-ci-suites-keep-going: all passed"; else echo "test-ci-suites-keep-going: $fails failed" >&2; exit 1; fi
