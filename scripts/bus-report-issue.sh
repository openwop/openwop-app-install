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
# line read "red" for four different mechanisms in one night), uploads a failure
# packet (release-bus.mjs failure-put; OPENWOP_FAILURE_PACKETS=off skips it) and posts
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
  lines=$(sed -e 's/\x1b\[[0-9;]*m//g' "$log" 2>/dev/null \
    | grep -E 'FAIL .*>|✗ Build failed|check-[a-z-]+:|Could not resolve' \
    | grep -vE '^\s*✓' | head -3)
  [ -n "$lines" ] || lines=$(sed -e 's/\x1b\[[0-9;]*m//g' "$log" 2>/dev/null \
    | grep -E 'AssertionError|Error:' | grep -vE '^\s*✓' | head -3)
  if [ -n "$lines" ]; then
    # Scan the WHOLE lines before cut truncates them (review-lane on #6727 at 6602a963a7):
    # a token halved by cut -c matches no shape on either side of the cut, so scanning
    # after truncating is no guard. scan checks the text raw AND escape-cleaned, so a
    # token split by a non-SGR escape (ya29.\e[K…) is caught too.
    if printf '%s\n' "$lines" | node "$ROOT/scripts/lib/release-bus.mjs" scan 2>/dev/null | grep -q 'scan ok'; then
      detail=$(printf '%s\n' "$lines" | cut -c1-220 | paste -sd ' | ' -)
    else
      detail="(failure lines withheld: they look like they carry a credential)"
    fi
  fi
fi
[ -n "$detail" ] || detail="(no failure line found in ${log##*/} — read the log)"

# The evidence itself goes on the bus too (ADR 0991 amendment, 2026-12-10): a log
# path only opens on THIS machine, and the reporter is a launchd job, so nobody is
# here to paste it. Upload a log excerpt plus Tracegate's red packets from the last
# OPENWOP_FAILURE_RED_MIN minutes; a credential-shaped file withholds the whole
# packet. Fail-open: no packet still sends the note.
packet=""; withheld=""
# Bound each local call (macOS has no timeout(1); perl's alarm survives exec).
bounded() { local s="$1"; shift; perl -e 'alarm shift; exec @ARGV or exit 127' "$s" "$@"; }
if [ -n "$log" ] && [ -r "$log" ] && [ "${OPENWOP_FAILURE_PACKETS:-on}" != "off" ]; then
  att_dir="$(mktemp -d "${TMPDIR:-/tmp}/bus-failure.XXXXXX")"
  attach=""
  if [ -f "$ROOT/scripts/tracegate.mjs" ]; then
    cutoff=$(node -e 'console.log(new Date(Date.now()-60000*Number(process.argv[1])).toISOString())' "${OPENWOP_FAILURE_RED_MIN:-180}")
    for id in $(bounded 20 node "$ROOT/scripts/tracegate.mjs" red list 2>/dev/null | awk -v c="$cutoff" '$1 >= c {print $2}' | head -3); do
      bounded 20 node "$ROOT/scripts/tracegate.mjs" red show "$id" > "$att_dir/red-$id.json" 2>/dev/null && attach="${attach:+$attach,}$att_dir/red-$id.json"
    done
  fi
  put=$(bounded 120 node "$ROOT/scripts/lib/release-bus.mjs" failure-put --repo "$repo" --prs "$(printf '%s' "$prs" | tr ' ' ',')" \
    --kind "$kind" --log "$log" ${attach:+--attach "$attach"} 2>/dev/null)
  packet=$(printf '%s\n' "$put" | sed -n 's/^release-bus: failure packet \([^ ]*\) gs:.*/\1/p')
  grep -q 'failure packet WITHHELD' <<< "$put" && withheld=1
  rm -rf "$att_dir"
fi

# A withheld packet means the log carries a credential, and $detail quotes that log:
# drop it (review-lane on #6727: a token on a FAIL line reached the note).
[ -n "$withheld" ] && detail="(failure lines withheld: the log looks like it carries a credential)"

first=$(printf '%s' "$prs" | tr ' ' '\n' | head -1)
host=$(hostname -s 2>/dev/null || hostname)
compose() {
  printf 'PR ISSUE [%s] %s #%s\n%s\nlog: %s (on %s)' "$kind" "$repo" "$prs" "$1" "${log:-n/a}" "$host"
  [ -n "$packet" ] && printf '\npacket: %s — read it: node scripts/lib/release-bus.mjs failure-show %s' "$packet" "$packet"
  [ -n "$withheld" ] && printf '\npacket: withheld; read the log on %s' "$host"
  return 0
}
send() {
  # The bus refuses >2000 chars.
  node "$ROOT/scripts/lib/release-bus.mjs" note --from "${OPENWOP_SESSION_NAME:-$host}" \
    --to '*' --re "pr-issue:${repo}#${first}" -- "$(compose "$1" | head -c 1900)" 2>&1 | tail -1
}
out=$(send "$detail")
# The note guard refused the quoted lines (no packet ran, or packets are off): the
# owner still hears about the red, without them.
case "$out" in *"NOT sent"*) out=$(send "(failure lines withheld: they look like they carry a credential)") ;; esac
printf '%s\n' "$out"
