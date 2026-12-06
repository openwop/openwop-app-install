#!/usr/bin/env bash
# Publish the MERGE QUEUE to the bus, and republish only when it changes.
#
# WHY. The bus carried my notes about individual verdicts, but never the queue
# itself — so another machine could not answer "what is openwop-app waiting on, and
# what is gating right now" without asking me. The queue is the shared object; it
# should be visible continuously, like the production line already is.
#
# Called by drain-backlog.sh and night-run.sh at every local status change: before
# a train, after its verdict, on a skip, and once at start. Throttled by a state
# hash so an idle queue does not chatter.
#
# Usage: scripts/bus-queue.sh [--force] [--reason "text"]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
CONFIG="${OPENWOP_NIGHT_CONFIG:-$CFG/night-repos}"
STATE="$CFG/queue-state.hash"
REQ="$CFG/requests.tsv"
FORCE=0; REASON=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --reason) REASON="${2:?-}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "bus-queue: unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -r "$CONFIG" ] || exit 0

slug_for() {
  case "$1" in
    openwop-app) echo openwop/openwop-app ;;
    myndhyve) echo myndhyve/myndhyve-app ;;
    kicktodo) echo kicktodo/kicktodo ;;
    *) echo "davidscotttufts/$1" ;;
  esac
}

body=""
while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  slug=$(slug_for "$name")
  counts=$(gh pr list --repo "$slug" --state open --json number,mergeable,isDraft --limit 200 2>/dev/null | python3 -c "
import json,sys
try: ps=json.load(sys.stdin)
except Exception: print('?'); raise SystemExit
elig=sum(1 for p in ps if p['mergeable']!='CONFLICTING' and not p['isDraft'])
conf=sum(1 for p in ps if p['mergeable']=='CONFLICTING')
draft=sum(1 for p in ps if p.get('isDraft'))
print(f'{len(ps)} open / {elig} gateable / {conf} conflicting / {draft} draft')
" 2>/dev/null)
  held="-"
  if [ -r "$REQ" ]; then
    r=$(awk -F'\t' -v n="$name" '$1==n && $3=="ready"{c++} END{print c+0}' "$REQ")
    h=$(awk -F'\t' -v n="$name" '$1==n && $3=="hold"{c++} END{print c+0}' "$REQ")
    v=$(awk -F'\t' -v n="$name" '$1==n && $3=="void"{c++} END{print c+0}' "$REQ")
    held="ready $r / hold $h / void $v"
  fi
  body="$body
$name: $counts | $held"
done < "$CONFIG"

holder=$(bash "$ROOT/scripts/heavy.sh" --status 2>/dev/null | sed -n 's/^holder: //p' | head -1)
swap=$(bash "$ROOT/scripts/heavy.sh" --status 2>/dev/null | sed -n 's/^swap free: \([0-9]*\).*/\1/p' | head -1)
text="MERGE QUEUE${REASON:+ ($REASON)}
$body
slot: ${holder:-unknown} · swap free ${swap:-?} MB"

hash=$(printf '%s' "$text" | shasum -a 256 | cut -d' ' -f1)
if [ "$FORCE" -eq 0 ] && [ -r "$STATE" ] && [ "$(cat "$STATE")" = "$hash" ]; then
  exit 0   # unchanged: no chatter
fi
printf '%s\n' "$hash" > "$STATE"

# The bus refuses >2000 chars; keep headroom for the envelope.
text=$(printf '%s' "$text" | head -c 1800)
node "$ROOT/scripts/lib/release-bus.mjs" note \
  --from "${OPENWOP_SESSION_NAME:-$(hostname -s 2>/dev/null || hostname)}" \
  --to '*' --re queue-status -- "$text" 2>&1 | tail -1
