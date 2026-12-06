#!/usr/bin/env bash
# Index of the per-session status files (ADR 1230 D4): one line per status/<session>.md.
#
# WHY. Every session used to edit its own section of ONE root STATUS.md, so status
# PRs from different sessions conflicted with each other and broke merge trains
# (2026-12-02: #6557 "CONFLICT (content): Merge conflict in STATUS.md"; 10 open
# STATUS PRs at once). One file per session cannot conflict with another session's
# file. The index is READ from the files each time, never committed, so it is not a
# shared file either.
#
# Usage: scripts/status-index.sh [--dir DIR] [--check]
#   prints: <session>  <Updated>  <Working on, first 100 chars>
#   --check  exits 1 if a file is malformed: its name must be <session>.md and its
#            first line `# <session>`, and it must have an **Updated:** field.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="$ROOT/status"; CHECK=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:?}"; shift 2 ;;
    --check) CHECK=1; shift ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "status-index: unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -d "$DIR" ] || { echo "status-index: no $DIR"; exit 0; }
bad=0; n=0
field() { sed -n "s/^- \*\*$1:\*\* *//p" "$2" | head -1; }
for f in "$DIR"/*.md; do
  [ -e "$f" ] || continue
  name="$(basename "$f" .md)"
  [ "$name" = README ] && continue
  n=$((n+1))
  if [ "$CHECK" = 1 ]; then
    [ "$(head -1 "$f")" = "# $name" ] || { echo "status-index: $f must start with '# $name'"; bad=1; }
    [ -n "$(field Updated "$f")" ] || { echo "status-index: $f has no '- **Updated:**' field"; bad=1; }
    continue
  fi
  printf '%-28s %-40s %s\n' "$name" "$(field Updated "$f" | cut -c1-40)" "$(field 'Working on' "$f" | cut -c1-100)"
done
[ "$CHECK" = 1 ] && { [ "$bad" = 0 ] && echo "status-index: $n session file(s) OK"; exit "$bad"; }
[ "$n" -gt 0 ] || echo "status-index: no session files in $DIR"
exit 0
