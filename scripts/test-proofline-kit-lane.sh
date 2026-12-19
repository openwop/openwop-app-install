#!/usr/bin/env bash
# ADR 1237 P5 — behaviour test for scripts/proofline-kit-lane.sh and its place in
# scripts/ci.sh. Drives the lane itself, never a full `npm run ci`:
#   1. ci.sh is `set -euo pipefail` and runs the lane BEFORE its first vitest
#      command, unguarded (no `|| true`), so a red lane stops the gate there;
#   2. the real kit is green in upstream AND adopter mode;
#   3. a hung kit is a RED at the bound, quickly; a red kit is a RED; a kit that
#      "passes" without emitting a manifest, or with a rule over 0 entries, is a RED;
#   4. the command override is honoured only with OPENWOP_PROOFLINE_KIT_LANE_SELFTEST=1,
#      so a gate that inherits OPENWOP_PROOFLINE_KIT_CMD still runs the real kit.
# Exit 0 when every check holds. ~15 s (two real emits).
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
LANE="$ROOT/scripts/proofline-kit-lane.sh"
CI="$ROOT/scripts/ci.sh"
FAILS=0
check() { # check <name> <0|1 expected-ok> <actual rc> [detail]
  local want=$2 rc=$3
  if { [ "$want" = 0 ] && [ "$rc" -eq 0 ]; } || { [ "$want" = 1 ] && [ "$rc" -ne 0 ]; }; then
    echo "ok   - $1"
  else
    echo "FAIL - $1 (rc=$rc) ${4:-}"; FAILS=$((FAILS + 1))
  fi
}

# ── 1. its place in the gate ────────────────────────────────────────────────
grep -q '^set -euo pipefail' "$CI"; check "ci.sh stops on the first failing command (set -euo pipefail)" 0 $?
LANE_AT=$(grep -n 'scripts/proofline-kit-lane.sh' "$CI" | grep -vE '^[0-9]+:[[:space:]]*#' | head -1 | cut -d: -f1)
[ -n "$LANE_AT" ]; check "ci.sh calls the lane" 0 $?
FIRST_VITEST=$(grep -nE '(npm run test|vitest\.mjs run|npx vitest)' "$CI" | grep -vE '^[0-9]+:[[:space:]]*#' | head -1 | cut -d: -f1)
[ -n "$FIRST_VITEST" ] && [ -n "$LANE_AT" ] && [ "$LANE_AT" -lt "$FIRST_VITEST" ]
check "the lane runs before ci.sh's first vitest command (line ${LANE_AT:-?} < ${FIRST_VITEST:-?})" 0 $?
! sed -n "${LANE_AT:-1}p" "$CI" | grep -qE '\|\| *(true|:)'; check "the lane's exit is not swallowed" 0 $?

# ── 2. the real kit ─────────────────────────────────────────────────────────
bash "$LANE" > /dev/null 2>&1; check "the real kit is green (upstream)" 0 $?
bash "$LANE" --adopter > /dev/null 2>&1; check "the real kit is green (adopter)" 0 $?

# ── 3. the lane refuses every non-pass (the override needs the self-test flag) ─
export OPENWOP_PROOFLINE_KIT_LANE_SELFTEST=1
T0=$(date +%s)
OPENWOP_PROOFLINE_KIT_TIMEOUT_S=2 OPENWOP_PROOFLINE_KIT_CMD='sleep 60' bash "$LANE" > /dev/null 2>&1; RC=$?
check "a hung kit is red" 1 "$RC"
[ $(( $(date +%s) - T0 )) -lt 15 ]; check "…at the bound, not after the hang" 0 $?
OPENWOP_PROOFLINE_KIT_CMD='exit 1' bash "$LANE" > /dev/null 2>&1; check "a red kit is red" 1 $?
OPENWOP_PROOFLINE_KIT_CMD='for r in a b c d e; do echo "  ✓ $r ok  [3 checked]"; done' bash "$LANE" > /dev/null 2>&1
check "a pass that emitted no manifest is red" 1 $?
OPENWOP_PROOFLINE_KIT_CMD='echo "proofline-manifest boot_ms=1"; for r in a b c d; do echo "  ✓ $r ok  [3 checked]"; done; echo "  ✓ e ok  [0 checked]"' bash "$LANE" > /dev/null 2>&1
check "a rule passing over 0 entries is red" 1 $?
OPENWOP_PROOFLINE_KIT_CMD='echo "proofline-manifest boot_ms=1"; echo "  ✓ a ok  [3 checked]"' bash "$LANE" > /dev/null 2>&1
check "too few rules passing is red" 1 $?
OPENWOP_PROOFLINE_KIT_CMD='echo "proofline-manifest boot_ms=1"; for r in a b c d e; do echo "  ✓ $r ok  [3 checked]"; done' bash "$LANE" > /dev/null 2>&1
check "control: a well-formed pass is green" 0 $?

# ── 4. outside this test the override is ignored ────────────────────────────
unset OPENWOP_PROOFLINE_KIT_LANE_SELFTEST
OPENWOP_PROOFLINE_KIT_CMD='echo "proofline-manifest boot_ms=1"; for r in a b c d e; do echo "  ✓ $r ok  [3 checked]"; done; exit 0' \
  bash "$LANE" --adopter > "${TMPDIR:-/tmp}/pkl-ignore.$$" 2>&1; RC=$?
grep -q 'OPENWOP_PROOFLINE_KIT_CMD ignored' "${TMPDIR:-/tmp}/pkl-ignore.$$" && grep -q '^proofline kit lane: green' "${TMPDIR:-/tmp}/pkl-ignore.$$" \
  && ! grep -qE '✓ [a-e] ok  \[3 checked\]' "${TMPDIR:-/tmp}/pkl-ignore.$$"
check "without OPENWOP_PROOFLINE_KIT_LANE_SELFTEST=1 the override is ignored and the real kit runs" 0 $?
rm -f "${TMPDIR:-/tmp}/pkl-ignore.$$"

[ "$FAILS" -eq 0 ] && echo "test-proofline-kit-lane: all checks hold" || echo "test-proofline-kit-lane: $FAILS check(s) FAILED"
exit $(( FAILS > 0 ))
