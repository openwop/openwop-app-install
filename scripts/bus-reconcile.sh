#!/usr/bin/env bash
# Reconcile the bus's view of inbound PRs against their LIVE state, and say so.
#
# WHY. A note says "READY: #945" once, and then the world moves: the branch gets a
# conflict from a neighbouring merge, the PR lands, or someone else closes it. The bus
# keeps the old claim forever, and a coordinator acting on it either wastes a gate or
# — worse — treats a HOLD as still in force after the PR merged. This checks every PR
# the bus has an opinion about and reports drift, so the bus stays a description of
# reality rather than a log of intentions.
#
# Usage: scripts/bus-reconcile.sh [--post] [--quiet]
#   --post   publish a note when drift is found (throttled by a state hash)
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
REQ="$CFG/requests.tsv"
STATE="$CFG/reconcile-state.hash"
POST=0; QUIET=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --post) POST=1; shift ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "bus-reconcile: unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -r "$REQ" ] || { [ "$QUIET" -eq 0 ] && echo "bus-reconcile: no requests.tsv"; exit 0; }

slug_for() {
  case "$1" in
    openwop-app) echo openwop/openwop-app ;;
    myndhyve) echo myndhyve/myndhyve-app ;;
    kicktodo) echo kicktodo/kicktodo ;;
    *) echo "davidscotttufts/$1" ;;
  esac
}

drift=""
# Last row per PR wins (the file is append-ordered), same rule bus-actions uses.
while IFS=$'\t' read -r repo pr action _src; do
  case "$repo" in ''|'#'*) continue ;; esac
  case "$action" in ready|hold) ;; *) continue ;; esac
  state=$(gh pr view "$pr" --repo "$(slug_for "$repo")" --json state,mergeable --jq '"\(.state) \(.mergeable)"' 2>/dev/null)
  [ -n "$state" ] || continue
  case "$state" in
    "OPEN CONFLICTING")
      # The bus says READY/HOLD, GitHub says it cannot merge. That is drift either way,
      # and for READY it means the queued gate would be wasted.
      drift="$drift
$repo#$pr was $action, now CONFLICTING" ;;
    "MERGED"*)
      [ "$action" = "hold" ] && drift="$drift
$repo#$pr was HOLD but is MERGED — the hold arrived too late" \
                             || drift="$drift
$repo#$pr was READY and is now MERGED (request satisfied)"
      ;;
    CLOSED*)
      drift="$drift
$repo#$pr was $action but is CLOSED" ;;
  esac
done < <(tail -n +2 "$REQ" | tac 2>/dev/null || tail -n +2 "$REQ")

if [ -z "$drift" ]; then
  [ "$QUIET" -eq 0 ] && echo "bus-reconcile: no drift"
  exit 0
fi
[ "$QUIET" -eq 0 ] && printf '%s\n' "$drift" | sed 's/^/  /'

[ "$POST" -eq 1 ] || exit 0
hash=$(printf '%s' "$drift" | shasum -a 256 | cut -d' ' -f1)
[ -r "$STATE" ] && [ "$(cat "$STATE")" = "$hash" ] && exit 0
printf '%s\n' "$hash" > "$STATE"
node "$ROOT/scripts/lib/release-bus.mjs" note \
  --from "${OPENWOP_SESSION_NAME:-$(hostname -s 2>/dev/null || hostname)}" \
  --to '*' --re pr-drift -- "INBOUND PR DRIFT (bus claim vs live GitHub):$(printf '%s' "$drift" | head -c 1500)" \
  2>&1 | tail -1
