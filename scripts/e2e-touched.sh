#!/usr/bin/env bash
# The quick check's browser step: run ONLY the functional e2e specs this branch's diff can
# affect (scripts/select-e2e-specs.mjs decides, and its header says how). Never the only
# gate: the full gate (`npm run ci`) still runs every functional spec, so a wrong selection
# costs a later red, never a missed one.
#
#   scripts/e2e-touched.sh [--base <ref>]      (called by scripts/ci.sh in quick mode)
#
# Selection ALL is NOT run here: when everything could be affected (the shell, the backend,
# shared e2e support), the quick check says so and leaves it to the full gate, which runs
# them anyway. NONE runs nothing. A SUBSET boots the e2e backend and runs those specs,
# excluding @serial, @advisory and @visual exactly as the gate's required pass does; a red
# fails the quick check.
#
# Skips, always printed: OPENWOP_CI_QUICK_E2E=0; no Chromium; no merge base (a shallow or
# remote-less checkout). Exit: 0 green or skipped, otherwise Playwright's exit code.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${OPENWOP_CI_E2E_BASE:-origin/main}"
[ "${1:-}" = --base ] && BASE="${2:?--base needs a ref}"

if [ "${OPENWOP_CI_QUICK_E2E:-1}" = 0 ]; then echo "e2e-touched: SKIPPED — OPENWOP_CI_QUICK_E2E=0"; exit 0; fi
if ! sel="$(node "$ROOT/scripts/select-e2e-specs.mjs" --base "$BASE" --json 2>&1)"; then
  echo "e2e-touched: SKIPPED — no selection against $BASE (${sel##*$'\n'}); the full gate runs every spec"
  exit 0
fi
node "$ROOT/scripts/select-e2e-specs.mjs" --base "$BASE" | sed 's/^/  /'
# The node one-liners print no trailing newline, so `read` must also take a last line
# that has none (`|| [ -n "$s" ]`): without it the LAST selected spec was dropped, and
# a one-spec selection left SPECS empty, which bash 3.2 (macOS) rejects under `set -u`.
mode="$(printf '%s' "$sel" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).mode))")"
SPECS=(); while IFS= read -r s || [ -n "$s" ]; do [ -n "$s" ] && SPECS+=("e2e/$s"); done < <(printf '%s' "$sel" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).specs.join('\n')))")
case "$mode" in
  none) echo "e2e-touched: no functional spec can be affected by this diff"; exit 0 ;;
  all) echo "e2e-touched: every spec could be affected; not run in the quick check — the full gate runs all of them"; exit 0 ;;
esac

# shellcheck source=lib/playwright-browsers.sh
. "$ROOT/scripts/lib/playwright-browsers.sh"
if ! playwright_browsers_present; then
  echo "e2e-touched: SKIPPED — Chromium not installed (npx playwright install chromium); ${#SPECS[@]} spec(s) left to the full gate"
  exit 0
fi
[ -f "$ROOT/backend/typescript/lib/index.js" ] || { echo "e2e-touched: the backend is not built (backend/typescript/lib/index.js)" >&2; exit 1; }
# shellcheck source=lib/gate-ports.sh
. "$ROOT/scripts/lib/gate-ports.sh"
E2E_PORT_BE="$(gate_pick_free_port 8080)" || { echo "e2e-touched: no free backend port" >&2; exit 1; }
E2E_PORT_FE="$(gate_pick_free_port 5173)" || { echo "e2e-touched: no free Vite port" >&2; exit 1; }
# shellcheck source=lib/e2e-backend.sh
. "$ROOT/scripts/lib/e2e-backend.sh"
trap 'e2e_backend_stop' EXIT
e2e_backend_start || exit 1
rc=0
( cd "$ROOT/frontend/react" \
    && OPENWOP_E2E_PORT="$E2E_PORT_FE" \
       OPENWOP_DEV_PROXY_TARGET="http://localhost:$E2E_PORT_BE" \
       VITE_OPENWOP_BASE_URL="/api" \
       VITE_OPENWOP_SSE_BASE_URL="http://localhost:$E2E_PORT_BE" \
       npx playwright test ${SPECS[@]+"${SPECS[@]}"} --grep-invert "@serial|@advisory|@visual" --pass-with-no-tests --output=test-results/touched ) || rc=$?
[ "$rc" = 0 ] && echo "e2e-touched: ${#SPECS[@]} selected spec(s) green" || echo "e2e-touched: selected specs FAILED (exit $rc)" >&2
exit "$rc"
