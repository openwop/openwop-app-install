#!/usr/bin/env bash
# Report a PR problem to the bus IMMEDIATELY, with the evidence.
#
# WHY. A red train or a drifted claim is only useful to its owner if it reaches them
# with the failing step, not as "the gate went red" in a status digest hours later.
# The rule is: the moment a PR has a problem, its owner hears it on the bus.
#
# Usage: scripts/bus-report-issue.sh <repo> <pr-or-list> <log-file> [--kind red|drift|conflict]
#
# It extracts the first real failure lines from the log (never the summary line — that
# line read "red" for four different mechanisms in one night) and posts
#   re=pr-issue:<repo>#<pr>
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="${1:?repo}"; prs="${2:?pr or list}"; log="${3:-}"; kind="red"
[ "${4:-}" = "--kind" ] && kind="${5:-red}"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
[ -r "$CFG/release.env" ] && { set -a; . "$CFG/release.env"; set +a; }

# Evidence: the first failures, not the verdict line.
detail=""
if [ -n "$log" ] && [ -r "$log" ]; then
  # Prefer the named failing test or build step — that is what the owner can act on.
  # An "Error:" line alone often names a symptom several calls away from the cause.
  detail=$(sed -e 's/\x1b\[[0-9;]*m//g' "$log" 2>/dev/null \
    | grep -E 'FAIL .*>|✗ Build failed|check-[a-z-]+:|Could not resolve' \
    | grep -vE '^\s*✓' | head -3 | cut -c1-220 | paste -sd ' | ' - 2>/dev/null)
  [ -n "$detail" ] || detail=$(sed -e 's/\x1b\[[0-9;]*m//g' "$log" 2>/dev/null \
    | grep -E 'AssertionError|Error:' | grep -vE '^\s*✓' | head -3 | cut -c1-220 | paste -sd ' | ' -)
fi
[ -n "$detail" ] || detail="(no failure line found in ${log##*/} — read the log)"

first=$(printf '%s' "$prs" | tr ' ' '\n' | head -1)
body="PR ISSUE [$kind] ${repo} #${prs}
$detail
log: ${log:-n/a}"

# The bus refuses >2000 chars.
body=$(printf '%s' "$body" | head -c 1900)
node "$ROOT/scripts/lib/release-bus.mjs" note \
  --from "${OPENWOP_SESSION_NAME:-$(hostname -s 2>/dev/null || hostname)}" \
  --to '*' --re "pr-issue:${repo}#${first}" -- "$body" 2>&1 | tail -1
