#!/usr/bin/env bash
# ADR 1210 D1 — find or start the pinned visual lane (the version-pinned Playwright
# image's run-server; frontend/react/e2e/pinned-browser.json) and print its endpoint.
# `npm run ci` does the same thing itself; run this to start the lane ahead of a gate,
# or to point a local Playwright run at the standard baselines:
#
#   export "$(bash scripts/e2e-pinned-lane.sh)"     # OPENWOP_E2E_PINNED_WS=ws://127.0.0.1:<port>/
#   ( cd frontend/react && npx playwright test e2e/design-system.spec.ts )
#
# Needs Docker. A container it starts is named owci-pinned-<short hostname>
# (OPENWOP_E2E_PINNED_NAME overrides) and left running; stop it with docker rm -f.
# Exit 1 with one line on stderr when the lane cannot be found or started.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/pinned-lane.sh
. "$ROOT/scripts/lib/pinned-lane.sh"
if pinned_lane_resolve "$ROOT"; then
  echo "  pinned visual lane: $PINNED_LANE_HOW" >&2
  echo "OPENWOP_E2E_PINNED_WS=$PINNED_LANE_WS"
else
  echo "pinned visual lane not running: $PINNED_LANE_BLOCKED" >&2
  exit 1
fi
