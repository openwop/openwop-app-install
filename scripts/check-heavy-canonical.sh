#!/usr/bin/env bash
# ADR 1232 D6: is a repo's vendored heavy slot the canonical one?
#
# Six repos on this machine share ONE heavy slot, and each carries its own copy
# of the script that arbitrates it. The copies drifted: MEASURED 2026-12-03,
# kicktodo's heavy.sh differed from openwop-app's by 203 diff lines and its
# test-heavy.sh lacked the memory-pressure pin added on 11-29, so its self-test
# read the host's real pressure and hung 1 h 50 m inside the slot. Copies that
# share a lock must speak the same protocol, so they must be the same bytes.
#
# The canonical copies are openwop-app's scripts/heavy.sh, scripts/test-heavy.sh
# and this file. This script compares a repo's copies with them and reports
# drift. It never edits anything: fixing a repo is a copy, made in that repo.
#
# Usage:
#   bash scripts/check-heavy-canonical.sh [--canonical <dir>] [--quiet] <repo-dir>...
#     --canonical  the checkout holding the canonical copies
#                  (default OPENWOP_HEAVY_CANONICAL_DIR, else this script's repo)
#
# Exit: 0 every repo matches; 1 a copy drifted or is missing; 64 usage.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CANON="${OPENWOP_HEAVY_CANONICAL_DIR:-$HERE}"
QUIET=0
FILES="scripts/heavy.sh scripts/test-heavy.sh scripts/check-heavy-canonical.sh"

usage() { sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 64; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --canonical) CANON="${2:?--canonical needs a dir}"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) usage ;;
    --) shift; break ;;
    -*) echo "check-heavy-canonical: unknown option $1" >&2; usage ;;
    *) break ;;
  esac
done
[ "$#" -gt 0 ] || usage

sha() { shasum -a 256 "$1" 2>/dev/null | cut -c1-12 || sha256sum "$1" | cut -c1-12; }
say() { [ "$QUIET" = 1 ] || printf '%s\n' "$*"; }

for f in $FILES; do
  [ -f "$CANON/$f" ] || { echo "check-heavy-canonical: the canonical $CANON/$f is missing" >&2; exit 64; }
done

drift=0
for repo in "$@"; do
  repo="${repo%/}"
  for f in $FILES; do
    if [ ! -f "$repo/$f" ]; then
      echo "MISSING  $repo/$f (canonical $(sha "$CANON/$f"))"
      drift=1
    elif cmp -s "$CANON/$f" "$repo/$f"; then
      say "ok       $repo/$f $(sha "$repo/$f")"
    else
      n=$(diff "$CANON/$f" "$repo/$f" 2>/dev/null | grep -c '^[<>]')
      echo "DRIFT    $repo/$f $(sha "$repo/$f") != canonical $(sha "$CANON/$f") ($n lines differ); copy $CANON/$f over it"
      drift=1
    fi
  done
done
exit "$drift"
