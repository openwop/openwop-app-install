#!/usr/bin/env bash
# Is bare origin/<base> green on the quick checks? (drain-backlog.sh asks before a train.)
#
# MEASURED 2026-12-01: main itself was red (new tar advisories reddened check-audit
# in the static checks), and the drain kept launching trains anyway. 40 trains
# failed within minutes, and their PRs were bisected and parked in drain-red.tsv
# for a fault none of them caused. A train can only blame a PR; it cannot tell
# "main is red" from "this PR is red". So the drain asks first, here.
#
# Usage: scripts/drain-main-health.sh <repo checkout> <sha> <log>
#   Checks out <sha> DETACHED in a persistent per-clone worktree beside the main
#   checkout (<main checkout>-mainhealth, or OPENWOP_MAIN_HEALTH_WT), installs the
#   dependencies only when a lockfile changed (merge-train.sh's rule), and runs the
#   repo's own `npm run ci:quick` (every repo the drain covers ships it). Run it
#   through heavy.sh: an install plus typechecks and builds is a heavy step.
#
# Exit: 0 green · 1 red (the quick checks failed; the failing step is the last line
#   of <log>, prefixed "failing step: ") · 3 could not check (worktree, checkout or
#   install failed: that is the machine, not main, and is never cached as red).
set -uo pipefail
DIR="${1:?repo checkout}"; SHA="${2:?sha}"; LOG="${3:?log}"
: > "$LOG"
note() { printf '%s\n' "$*" >> "$LOG"; }

COMMON="$(git -C "$DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || { note "main-health: $DIR is not a git checkout"; exit 3; }
MAIN_CHECKOUT="$(dirname "$COMMON")"
WT="${OPENWOP_MAIN_HEALTH_WT:-${MAIN_CHECKOUT}-mainhealth}"

# One check per clone at a time: the worktree is shared by every drain on this clone.
LOCK="${WT}.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  other="$(cat "$LOCK/pid" 2>/dev/null)"
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then note "main-health: another check holds $LOCK (pid $other)"; exit 3; fi
  rm -rf "$LOCK"; mkdir "$LOCK" || { note "main-health: cannot take $LOCK"; exit 3; }
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT

git -C "$DIR" cat-file -e "${SHA}^{commit}" 2>/dev/null || git -C "$DIR" fetch -q origin 2>>"$LOG"
if [ ! -e "$WT/.git" ]; then
  note "main-health: creating the worktree $WT"
  git -C "$DIR" worktree prune 2>/dev/null
  git -C "$DIR" worktree add -q --detach "$WT" "$SHA" >>"$LOG" 2>&1 || { note "main-health: worktree add failed"; exit 3; }
fi
# Nothing in this worktree is anyone's work: it only ever holds a detached main tip.
# Still, refuse a dirty tree rather than discard it.
if [ -n "$(git -C "$WT" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  note "main-health: $WT has tracked changes; not touching it"; exit 3
fi
git -C "$WT" checkout -q --detach "$SHA" >>"$LOG" 2>&1 || { note "main-health: checkout of $SHA failed"; exit 3; }

# One Node for the installs AND the checks (a native module built under one major
# and loaded under another fails as a broken install).
if [ -f "$WT/scripts/lib/pin-node.sh" ]; then
  # shellcheck source=lib/pin-node.sh
  . "$WT/scripts/lib/pin-node.sh"; pin_node "$WT" >>"$LOG" 2>&1
fi

# merge-train.sh's install rule: install when node_modules is missing, or when the
# lockfile is newer than npm's marker AND its content is not the one ci.sh stamped.
needs_install() {
  local d="$WT/$1"
  [ -f "$d/package-lock.json" ] || return 1
  [ -d "$d/node_modules" ] || return 0
  [ "$d/package-lock.json" -nt "$d/node_modules/.package-lock.json" ] || return 1
  [ "$(cat "$d/node_modules/.openwop-ci-lock-sha" 2>/dev/null)" != "$(shasum -a 256 "$d/package-lock.json" | cut -d' ' -f1)" ]
}
for ws in . backend/typescript frontend/react; do
  needs_install "$ws" || continue
  note "main-health: installing $ws"
  # npm 10.9.8 for the backend: npm >= 11.5 drops @azure/core-rest-pipeline at
  # install time (CLAUDE.md, ADR 0739).
  if [ "$ws" = backend/typescript ]; then
    ( cd "$WT/$ws" && npx -y npm@10.9.8 ci ) >>"$LOG" 2>&1 || { note "main-health: install of $ws failed"; exit 3; }
  else
    ( cd "$WT/$ws" && npm ci ) >>"$LOG" 2>&1 || { note "main-health: install of $ws failed"; exit 3; }
    [ "$ws" = . ] && shasum -a 256 "$WT/package-lock.json" | cut -d' ' -f1 > "$WT/node_modules/.openwop-ci-lock-sha"
  fi
done

note "main-health: npm run ci:quick on ${SHA:0:12}"
( cd "$WT" && npm run ci:quick ) >>"$LOG" 2>&1
rc=$?
[ "$rc" -eq 0 ] && { note "main-health: GREEN"; exit 0; }

# Name the failing step: a background lane says so itself; otherwise it is the
# last step ci.sh announced (`▶ <name> [+Ns]`). Colour codes stripped.
plain="$(sed $'s/\033\\[[0-9;]*m//g' "$LOG")"
step="$(printf '%s\n' "$plain" | grep -oE "background lane '[^']+' FAILED" | tail -1)"
[ -n "$step" ] || step="$(printf '%s\n' "$plain" | grep -E '^▶ ' | tail -1 | sed -E 's/^▶ //; s/ \[\+[0-9]+s\]$//')"
[ -n "$step" ] || step="npm run ci:quick exited $rc"
note "failing step: $(printf '%s' "$step" | tr -d '\t' | cut -c1-200)"
exit 1
