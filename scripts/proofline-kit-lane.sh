#!/usr/bin/env bash
# ADR 1237 P5 — the Proofline kit lane. scripts/ci.sh runs it before any vitest
# lane; a red here stops the gate (ci.sh is `set -euo pipefail`).
#
#   scripts/proofline-kit-lane.sh            upstream mode (this repo, docs/steward present)
#   scripts/proofline-kit-lane.sh --adopter  ADR 1217 D4 adopter mode
#
# GREEN only when all of these hold:
#   1. the kit (`npm run -s proofline:kit`, which emits the manifest) exits 0
#      within OPENWOP_PROOFLINE_KIT_TIMEOUT_S (default 300). A hung boot is a RED
#      at the bound, never a stalled gate;
#   2. the manifest was emitted in THIS run (a `proofline-manifest boot_ms=` line),
#      so a script that lost its --emit, or points at a missing entry, cannot pass;
#   3. at least 4 rules passed and no passing rule checked 0 entries: an empty
#      manifest is a red, not a quiet green.
#
# OPENWOP_PROOFLINE_KIT_CMD replaces the kit command, but ONLY together with
# OPENWOP_PROOFLINE_KIT_LANE_SELFTEST=1: it exists for scripts/test-proofline-kit-lane.sh
# to drive a hang and an empty pass. A gate that merely inherits the variable runs
# the real kit (and says so). Run from anywhere.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BOUND=${OPENWOP_PROOFLINE_KIT_TIMEOUT_S:-300}
ADOPTER=0
[ "${1:-}" = --adopter ] && ADOPTER=1

# bounded <secs> <cmd…> — macOS ships no `timeout` (same helper as preflight-machine.sh).
# The command runs in its own process group and the WHOLE group is killed at the
# bound (exit 142), so a hung tsx/node child cannot hold the lane open.
bounded() {
  perl -e '$t = shift; $p = fork; die "fork: $!" unless defined $p;
    if (!$p) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{ALRM} = sub { kill "KILL", -$p; waitpid($p, 0); exit 142 }; alarm $t;
    waitpid($p, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@"
}

red() { echo "proofline kit lane: RED — $*" >&2; exit 1; }

OUT=$(mktemp "${TMPDIR:-/tmp}/proofline-kit-lane.XXXXXX")
trap 'rm -f "$OUT"' EXIT

if [ -n "${OPENWOP_PROOFLINE_KIT_CMD:-}" ] && [ "${OPENWOP_PROOFLINE_KIT_LANE_SELFTEST:-}" != 1 ]; then
  echo "proofline kit lane: OPENWOP_PROOFLINE_KIT_CMD ignored (only the lane's own test may set it, with OPENWOP_PROOFLINE_KIT_LANE_SELFTEST=1)" >&2
fi
if [ -n "${OPENWOP_PROOFLINE_KIT_CMD:-}" ] && [ "${OPENWOP_PROOFLINE_KIT_LANE_SELFTEST:-}" = 1 ]; then
  ( cd "$ROOT/backend/typescript" && bounded "$BOUND" bash -c "$OPENWOP_PROOFLINE_KIT_CMD" ) >"$OUT" 2>&1
elif [ "$ADOPTER" = 1 ]; then
  ( cd "$ROOT/backend/typescript" && bounded "$BOUND" npm run -s proofline:kit -- --adopter ) >"$OUT" 2>&1
else
  ( cd "$ROOT/backend/typescript" && bounded "$BOUND" npm run -s proofline:kit ) >"$OUT" 2>&1
fi
RC=$?
cat "$OUT"

[ "$RC" -eq 142 ] && red "the kit did not finish within ${BOUND}s (a hung boot is a red, not a stall; OPENWOP_PROOFLINE_KIT_TIMEOUT_S)"
[ "$RC" -eq 0 ] || red "the kit exited $RC"
grep -q '^proofline-manifest boot_ms=' "$OUT" \
  || red "the kit passed without emitting a manifest in this run (is --emit missing from the proofline:kit script?)"
PASSED=$(grep -cE '^  ✓ ' "$OUT" || true)
[ "$PASSED" -ge 4 ] || red "only $PASSED rule(s) passed; the kit runs 5 (4 in adopter mode)"
if grep -E '^  ✓ ' "$OUT" | grep -q '\[0 checked\]'; then
  red "a rule passed over 0 entries: $(grep -E '^  ✓ ' "$OUT" | grep '\[0 checked\]' | sed 's/^ *//' | head -3 | tr '\n' ';')"
fi
echo "proofline kit lane: green ($PASSED rules, mode $([ "$ADOPTER" = 1 ] && echo adopter || echo upstream))"
