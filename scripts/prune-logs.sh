#!/usr/bin/env bash
# Keep release logs from eating the disk.
#
# MEASURED 2026-11-29: one casavoga train log reached 1.2 GB and the volume sat at
# 97% (27 GB free). Twice, a single train's log was the largest thing on the disk.
# A full disk does not fail one job — it fails every job, including the deploy that
# would have freed the space. So this is a guard, not housekeeping.
#
# Usage: scripts/prune-logs.sh [dir ...] [--max-mb N] [--keep N]
#   default dirs: ~/.config/openwop/night-reports
#   --max-mb 64   truncate a single log above this, keeping the last 4,000 lines
#   --keep 12     delete the oldest logs beyond this many per name prefix
set -uo pipefail
MAX_MB=64
KEEP=12
DIRS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --max-mb) MAX_MB="${2:?}"; shift 2 ;;
    --keep) KEEP="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) DIRS+=("$1"); shift ;;
  esac
done
[ "${#DIRS[@]}" -gt 0 ] || DIRS=("${OPENWOP_LOG_DIR:-$HOME/.config/openwop/night-reports}")
MAX_BYTES=$(( MAX_MB * 1024 * 1024 ))

freed=0
for d in "${DIRS[@]}"; do
  [ -d "$d" ] || continue
  # 1. Truncate an oversized log, keeping its tail. The verdict lines are at the
  #    end, so the tail is the part worth keeping.
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    size=$(stat -f '%z' "$f" 2>/dev/null || stat -c '%s' "$f" 2>/dev/null)
    [ -n "${size:-}" ] && [ "$size" -gt "$MAX_BYTES" ] || continue
    # Never a LIVE log: replacing it with `mv` leaves the writer on the unlinked
    # inode, so every later line (the verdict, the culprit) is lost, and the
    # drain then reads a red as "the whole batch" (2026-11-30: an 81 MB train
    # log was cut mid-gate and the train kept writing 256 MB into a deleted file).
    if command -v lsof >/dev/null 2>&1 && [ -n "$(lsof -t -- "$f" 2>/dev/null)" ]; then continue; fi
    [ -z "$(find "$f" -mmin -30 2>/dev/null)" ] || continue
    tmp="$f.tmp.$$"
    {
      printf '[prune-logs] TRUNCATED %s — this log was %s MB, only the last 4 MB are kept.\n' \
        "$(basename "$f")" "$(( size / 1048576 ))"
      # BYTES, not lines: these logs contain single JSON lines hundreds of KB long,
      # so `tail -n 4000` left a 1112 MB file untouched (measured 2026-11-29).
      tail -c 4194304 "$f"
    } > "$tmp" && mv "$tmp" "$f"
    after=$(stat -f '%z' "$f" 2>/dev/null || stat -c '%s' "$f" 2>/dev/null)
    freed=$(( freed + size - after ))
    echo "prune-logs: truncated $(basename "$f") $(( size / 1048576 ))MB -> $(( after / 1048576 ))MB"
  done < <(find "$d" -maxdepth 1 -type f -name '*.log' -size +"${MAX_MB}"M 2>/dev/null)

  # 2. Keep only the newest KEEP logs per prefix (drain-<stamp>-<repo>-<n> → drain).
  for prefix in $(find "$d" -maxdepth 1 -type f -name '*.log' 2>/dev/null | sed -n 's#.*/\([a-z-]*\)[-.].*#\1#p' | sort -u); do
    n=0
    while IFS= read -r f; do
      n=$((n+1))
      [ "$n" -le "$KEEP" ] && continue
      if command -v lsof >/dev/null 2>&1 && [ -n "$(lsof -t -- "$f" 2>/dev/null)" ]; then continue; fi
      size=$(stat -f '%z' "$f" 2>/dev/null || stat -c '%s' "$f" 2>/dev/null)
      freed=$(( freed + ${size:-0} ))
      rm -f "$f"
    done < <(find "$d" -maxdepth 1 -type f -name "$prefix*.log" -exec ls -t {} + 2>/dev/null)
  done
done

[ "$freed" -gt 0 ] && echo "prune-logs: reclaimed $(( freed / 1048576 )) MB"
exit 0
