#!/usr/bin/env bash
# One watchdog tick for launchd (ADR 1253 P5): load the release credentials so the
# bus note can be written, then read the heavy slot once. Installed by
# scripts/setup-release-machine.sh as dev.openwop.watchdog (every 300 s).
# Always exits 0: a finding is reported, not a launchd failure.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
if [ -r "$CFG/release.env" ]; then set -a; . "$CFG/release.env"; set +a; fi
printf '%s ' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# Node waits for the notifier and bus children before it exits.
node "$ROOT/scripts/pipeline-watchdog.mjs" --notify --bus || true
exit 0
