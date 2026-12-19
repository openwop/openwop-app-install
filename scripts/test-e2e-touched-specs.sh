#!/usr/bin/env bash
# e2e-touched.sh turns the selector's JSON into a SPECS array. Its node one-liner
# prints no trailing newline, and a plain `while read` drops a last line without
# one: the quick check then skipped the last selected spec, and with ONE spec
# SPECS was empty and bash 3.2 failed under `set -u` (2026-12-10, openwop-app
# #6742's quick check). This runs the script's real SPECS line, not a copy.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LINE="$(grep -E '^SPECS=\(\); while' "$ROOT/scripts/e2e-touched.sh")"
[ -n "$LINE" ] || { echo "✗ could not find the SPECS line in e2e-touched.sh"; exit 1; }
fail=0
check() {
  local sel="$1" want="$2" got
  got="$(sel="$sel" bash -uc "$LINE"'
printf "%s\n" ${SPECS[@]+"${SPECS[@]}"} | paste -sd, -')"
  if [ "$got" = "$want" ]; then echo "  ✓ $want"; else echo "  ✗ wanted [$want], got [$got]"; fail=1; fi
}
check '{"mode":"subset","specs":["a.spec.ts"]}' 'e2e/a.spec.ts'
check '{"mode":"subset","specs":["a.spec.ts","b.spec.ts","c.spec.ts"]}' 'e2e/a.spec.ts,e2e/b.spec.ts,e2e/c.spec.ts'
check '{"mode":"none","specs":[]}' ''
[ "$fail" = 0 ] && echo "✓ e2e-touched keeps every selected spec" || { echo "✗ e2e-touched drops selected specs"; exit 1; }
