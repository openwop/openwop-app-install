#!/usr/bin/env bash
# Read the cross-machine release bus into an inbox, without re-reading history.
#
# WHY. The release-manager rules say "read the bus at every status pass". Nothing
# enforced it, so on 2026-11-28 three sessions sent the coordinator notes —
# including "do NOT gate #6336" and six READY heads — and they sat unread for
# hours. A rule with no mechanism is a wish.
#
# This keeps a WATERMARK (the last event file seen) and appends only newer notes
# addressed to you or to `*`. Listing is prefix-scoped by date, because the bucket
# holds thousands of events and a full listing is what made `notes --for` time out.
#
# Usage: scripts/bus-inbox.sh [--name <session>] [--digest] [--reset]
#   --digest   print only the new notes (what the night report wants)
# The inbox is ~/.config/openwop/inbox.md; the watermark sits beside it.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
INBOX="$CFG/inbox.md"
MARK="$CFG/bus-watermark"
BUCKET="${OPENWOP_RELEASE_BUS_BUCKET:-openwop-dev-release-queue}"
NAME="${OPENWOP_SESSION_NAME:-$(hostname -s 2>/dev/null || hostname)}"
DIGEST=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?}"; shift 2 ;;
    --digest) DIGEST=1; shift ;;
    --reset) rm -f "$MARK"; shift ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "bus-inbox: unknown arg $1" >&2; exit 2 ;;
  esac
done
mkdir -p "$CFG" || exit 1
command -v gcloud >/dev/null 2>&1 || { echo "bus-inbox: gcloud not on PATH"; exit 0; }
# Every call goes through gcloud-storage.mjs: no multiprocessing worker pool, and a
# hung call is bounded and killed with its whole process group (orphaned gcloud
# workers, MEASURED 2026-12-01 — see that file).
GS="$ROOT/scripts/lib/gcloud-storage.mjs"
GS_TIMEOUT_MS="${OPENWOP_BUS_INBOX_TIMEOUT_MS:-30000}"

last="$(cat "$MARK" 2>/dev/null || echo '')"
tmp="$(mktemp "${TMPDIR:-/tmp}/businbox.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

# Prefix-scoped listing: today and yesterday are enough for a 15-minute cadence and
# keep a full 4,000-object listing out of the path.
for day in $(TZ=UTC date -v-1d +%Y%m%d 2>/dev/null || date -u -d 'yesterday' +%Y%m%d) $(date -u +%Y%m%d); do
  node "$GS" "$GS_TIMEOUT_MS" ls "gs://$BUCKET/events/$day*" 2>/dev/null
done | sort | while read -r uri; do
  [ -n "$uri" ] || continue
  base="$(basename "$uri" .json)"
  [ -n "$last" ] && [[ "$base" > "$last" ]] || [ -z "$last" ] || continue
  echo "$uri"
done > "$tmp"

count=0
newmark="$last"
while read -r uri; do
  [ -n "$uri" ] || continue
  base="$(basename "$uri" .json)"
  body="$(node "$GS" "$GS_TIMEOUT_MS" cat "$uri" 2>/dev/null)" || continue
  note="$(printf '%s' "$body" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: raise SystemExit
if d.get('kind')!='note': raise SystemExit
to=str(d.get('to') or '')
if to in ('*','') or '$NAME' in to:
    print('|'.join([str(d.get('from') or '?'), str(d.get('re') or ''), (d.get('text') or '').replace(chr(10),' ')]))
" 2>/dev/null)"
  if [ -n "$note" ]; then
    IFS='|' read -r frm re text <<< "$note"
    printf -- '- **%s** · `%s` — %s\n' "$frm" "$re" "$text" >> "$INBOX"
    [ "$DIGEST" -eq 1 ] && printf -- '- **%s** · `%s` — %s\n' "$frm" "$re" "${text:0:400}"
    count=$((count+1))
  fi
  newmark="$base"
done < "$tmp"

[ -n "$newmark" ] && printf '%s\n' "$newmark" > "$MARK"
[ "$DIGEST" -eq 0 ] && echo "bus-inbox: $count new note(s) → $INBOX"
exit 0
