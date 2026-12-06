#!/usr/bin/env bash
# ADR 1228 — run the gate's STATIC checks on a checkout, exactly as ci.sh runs them.
#
#   bash scripts/lib/docs-lane-static.sh <checkout>
#
# The block between `# >>> static checks` and `# <<< static checks` in
# <checkout>/scripts/ci.sh is extracted and run with ROOT=<checkout>. That block
# is every `check-*` / `gen-* --check` the gate runs before its suites: ADR
# numbering (check-adr-refs, the #6505 red), the ADR 0548 roll-up, root docs,
# the feature-dependency map, the steward probes, and the rest. Extracting it
# instead of listing it means a check added to the gate is a check the docs lane
# runs, with no second list to forget.
#
# It FAILS (exit 1) if the markers are missing, appear more than once, or the
# block is implausibly small: a docs lane that ran zero checks must never read
# as green. scripts/test-docs-lane.sh witnesses that.
set -euo pipefail
R="${1:?usage: docs-lane-static.sh <checkout>}"
R="$(cd "$R" && pwd)"
CI="$R/scripts/ci.sh"
[ -f "$CI" ] || { echo "docs-lane-static: no $CI" >&2; exit 1; }
open=$(grep -c '^# >>> static checks' "$CI" || true)
close=$(grep -c '^# <<< static checks' "$CI" || true)
if [ "$open" != 1 ] || [ "$close" != 1 ]; then
  echo "docs-lane-static: ci.sh must carry exactly one '# >>> static checks' and one '# <<< static checks' marker (found $open/$close)" >&2
  exit 1
fi
BLOCK="$(sed -n '/^# >>> static checks/,/^# <<< static checks/p' "$CI")"
n=$(grep -cE '^[[:space:]]*node "\$ROOT/scripts/' <<<"$BLOCK" || true)
floor="${OPENWOP_DOCSLANE_STATIC_FLOOR:-10}"
if [ "$n" -lt "$floor" ]; then
  echo "docs-lane-static: the static block runs only $n node checks (floor $floor) — refusing to call that a gate" >&2
  exit 1
fi
CI_T0=$(date +%s)
export CI_T0
# shellcheck disable=SC2016
ROOT="$R" bash -c '
  set -euo pipefail
  step() { printf "\n\033[1m▶ %s\033[0m \033[2m[+%ss]\033[0m\n" "$*" "$(( $(date +%s) - CI_T0 ))"; }
  skip() { printf "\n\033[2m↷ skipped %s\033[0m\n" "$*"; }
  cd "$ROOT"
  eval "$1"
' docs-lane-static "$BLOCK"
echo "docs-lane-static: $n static checks green on $(git -C "$R" rev-parse --short HEAD)"
