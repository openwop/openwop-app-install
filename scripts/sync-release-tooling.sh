#!/usr/bin/env bash
# Carry the release and deploy tooling to the white-label repos, one PR per repo.
#
# WHY. Release and deploy tooling is fixed here, in openwop-app, but it reached the
# white-labels (bookai, casavoga, kicktodo, myndhyve-app, decktalk) only through
# occasional FULL bundle syncs. So every white-label ran stale tooling, and each
# fix was hand-ported, differently, per repo. MEASURED 2026-12-01: bookai lacked
# #6322 (scripts/lib/firebase-identity.sh), so its unattended deploys failed with
# "Account <sa> not found"; casavoga, kicktodo and myndhyve-app carried hand-ports
# of the same fix, myndhyve-app's train fixes ran to 316 diff lines. The user decided
# (2026-12-01) that the release manager owns an automated TOOLING-ONLY sync, apart
# from full syncs.
#
# WHAT MOVES: the roots in scripts/release-tooling.list (deploy, preflight, verify,
# update-env, the merge train, heavy.sh, the release bus, and their tests) plus the
# transitive closure of the scripts/ files they use, read by
# scripts/lib/release-tooling.mjs. The list's excludes bound the closure at
# subsystems that are not release tooling (ci.sh, Tracegate, the remote gate, the
# conformance lists), each with the reason.
#
# Per repo, each run:
#   1. BASE: the newest marker on the default branch: a full sync ("sync: white-label
#      bundle from openwop-app @ <sha>") or a tooling sync (a Release-Tooling-From:
#      trailer). After a tooling sync, each file's base is the upstream commit it was
#      last taken at (scripts/release-tooling.paths in the white-label). No marker,
#      or a marker the repo's <adopter>/upstream.json disagrees with → skip the repo.
#   2. MERGE each file: `git merge-file` of ours (the white-label) against theirs
#      (openwop-app at --upstream-ref, default origin/main). Missing → added. A
#      CONFLICT is never written: that file and every file that uses it are left as
#      they are and reported.
#   3. REFS: a changed file whose hard reference would not exist in the result is
#      skipped too (and so are its users). A broken reference never ships.
#   4. BOUNDARY: an adopter boundary check (<adopter>/scripts/check-boundar*.mjs) is
#      taught ONCE to treat scripts/release-tooling.paths as upstream-managed, with
#      a note in <adopter>/docs/upgrades.md, so later syncs need no edit there.
#   5. SHIP: one commit, "chore(tooling): sync release tooling from openwop-app
#      @ <short>" with the trailer, on branch chore/release-tooling-sync from a scratch
#      worktree at origin/<default>, and ONE PR. A re-run rebuilds the branch and
#      force-pushes with lease only when the branch holds nothing but this tool's
#      commits, and only when the tree differs. Nothing to change → nothing happens.
# Nothing here gates or merges: the PR goes through the repo's own gate.
#
# Usage: scripts/sync-release-tooling.sh [--repo name] [--dry-run] [--upstream-ref ref]
#   --repo name         only this repo from the night-repos config (name=dir lines)
#   --dry-run           plan and report per repo; write, commit and push nothing
#   --upstream-ref ref  the openwop-app commit to take (default origin/main)
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
CONFIG="${OPENWOP_NIGHT_CONFIG:-$CFG/night-repos}"
UPSTREAM="${OPENWOP_TOOLING_UPSTREAM:-$ROOT}"
SCRATCH="${OPENWOP_TOOLING_SCRATCH:-$CFG/tooling-sync}"
GH="${OPENWOP_GH:-gh}"
PLANNER="$ROOT/scripts/lib/release-tooling.mjs"
BRANCH="chore/release-tooling-sync"
SUBJECT_PREFIX="chore(tooling): sync release tooling from openwop-app @"
ONLY=""; DRY=0; UP_REF="origin/main"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) ONLY="${2:?--repo needs a name}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --upstream-ref) UP_REF="${2:?--upstream-ref needs a ref}"; shift 2 ;;
    -h|--help) sed -n '2,46p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "sync-release-tooling: unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -r "$CONFIG" ] || { echo "sync-release-tooling: no repo config at $CONFIG" >&2; exit 2; }

case "$UP_REF" in origin/*) git -C "$UPSTREAM" fetch -q origin || { echo "sync-release-tooling: fetch of upstream failed" >&2; exit 1; } ;; esac
THEIRS="$(git -C "$UPSTREAM" rev-parse --verify -q "$UP_REF^{commit}")" || { echo "sync-release-tooling: $UP_REF is not a commit in $UPSTREAM" >&2; exit 2; }
SHORT="$(git -C "$UPSTREAM" rev-parse --short=10 "$THEIRS")"
common_dir() { ( cd "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P ); }
UP_COMMON="$(common_dir "$UPSTREAM")"
echo "sync-release-tooling: upstream $SHORT ($UP_REF)$([ "$DRY" -eq 1 ] && echo ', DRY RUN')"

sync_repo() {  # sync_repo <name> <dir>
  local name="$1" dir="$2" base out rc slug remote_head foreign wt p mode new_tree pr pushed=0
  local paths=()
  echo
  echo "== $name ($dir)"
  git -C "$dir" fetch -q --prune origin 2>/dev/null || { echo "  SKIP: fetch failed"; return 0; }
  base="$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')"
  [ -n "$base" ] && [ "$base" != HEAD ] || { echo "  SKIP: origin/HEAD is not set (git remote set-head origin --auto)"; return 0; }
  echo "  default branch: $base"
  out="$(mktemp -d "${TMPDIR:-/tmp}/rt-plan.XXXXXX")"
  node "$PLANNER" plan --upstream "$UPSTREAM" --theirs "$THEIRS" --wl "$dir" --tip "origin/$base" --out "$out" | tee "$out/report.txt"
  rc="${PIPESTATUS[0]}"
  if [ "$rc" -eq 3 ]; then rm -rf "$out"; return 0; fi
  if [ "$rc" -ne 0 ]; then echo "  ERROR: the planner failed (exit $rc)"; rm -rf "$out"; return 0; fi
  if [ ! -s "$out/files.tsv" ]; then rm -rf "$out"; return 0; fi
  if [ "$DRY" -eq 1 ]; then
    echo "  dry run: would commit $(grep -c . "$out/files.tsv") path(s) to $BRANCH and open or update its PR"
    rm -rf "$out"; return 0
  fi

  # The branch is this tool's: rebuild it only if nobody else committed to it.
  remote_head="$(git -C "$dir" rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || true)"
  if [ -n "$remote_head" ]; then
    foreign="$(git -C "$dir" log --format=%s "origin/$base..$remote_head" | grep -vF "$SUBJECT_PREFIX" | head -1)"
    if [ -n "$foreign" ]; then
      echo "  SKIP: $BRANCH holds a commit this tool did not write (\"$foreign\"); not force-pushing over it"
      rm -rf "$out"; return 0
    fi
  fi

  mkdir -p "$SCRATCH"
  wt="$SCRATCH/$name"
  git -C "$dir" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$wt"
  git -C "$dir" worktree add -q --detach "$wt" "origin/$base" || { echo "  ERROR: scratch worktree failed"; rm -rf "$out"; return 0; }
  while IFS="$(printf '\t')" read -r p mode; do
    [ -n "$p" ] || continue
    mkdir -p "$wt/$(dirname "$p")"
    cp "$out/files/$p" "$wt/$p"
    if [ "$mode" = 100755 ]; then chmod +x "$wt/$p"; else chmod -x "$wt/$p"; fi
    paths+=("$p")
  done < "$out/files.tsv"
  git -C "$wt" add -- "${paths[@]}"
  {
    echo "$SUBJECT_PREFIX $SHORT"
    echo
    echo "Release and deploy tooling from openwop-app, three-way merged per file by"
    echo "openwop-app scripts/sync-release-tooling.sh."
    echo
    sed -n '/^  base:/,$p' "$out/report.txt"
    echo
    echo "Release-Tooling-From: $THEIRS"
  } > "$out/msg"
  if ! git -C "$wt" -c commit.gpgsign=false commit -q -s -F "$out/msg"; then
    echo "  ERROR: commit failed"; git -C "$dir" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$out"; return 0
  fi
  new_tree="$(git -C "$wt" rev-parse 'HEAD^{tree}')"
  if [ -n "$remote_head" ] && [ "$(git -C "$dir" rev-parse "$remote_head^{tree}")" = "$new_tree" ]; then
    echo "  $BRANCH already carries this tree: nothing pushed"
  elif git -C "$wt" push -q --force-with-lease="refs/heads/$BRANCH:$remote_head" origin "HEAD:refs/heads/$BRANCH"; then
    pushed=1
    echo "  pushed $BRANCH ($(git -C "$wt" rev-parse --short HEAD))"
  else
    echo "  ERROR: push refused (the branch moved under the lease?)"
  fi
  git -C "$dir" worktree remove --force "$wt" >/dev/null 2>&1

  slug="$(git -C "$dir" remote get-url origin | sed -E 's#.*github\.com[:/]##; s#\.git$##')"
  { sed -n '3,$p' "$out/msg" | sed '/^Release-Tooling-From:/d'; echo; echo "Upstream: openwop/openwop-app@$THEIRS"; } > "$out/body.md"
  pr="$("$GH" pr list --repo "$slug" --head "$BRANCH" --base "$base" --state open --json number --jq '.[0].number // empty' 2>/dev/null)"
  if [ -z "$pr" ] && [ "$pushed" -eq 1 ]; then
    "$GH" pr create --repo "$slug" --base "$base" --head "$BRANCH" --title "$SUBJECT_PREFIX $SHORT" --body-file "$out/body.md" || echo "  ERROR: gh pr create failed"
  elif [ -z "$pr" ]; then
    echo "  $BRANCH is current but has no open PR (closed by hand?): not reopening"
  elif [ "$pushed" -eq 1 ]; then
    "$GH" pr edit "$pr" --repo "$slug" --title "$SUBJECT_PREFIX $SHORT" --body-file "$out/body.md" >/dev/null || echo "  ERROR: gh pr edit #$pr failed"
    echo "  updated PR #$pr"
  else
    echo "  PR #$pr is current"
  fi
  rm -rf "$out"
}

while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  [ "$name" = openwop-app ] && continue
  [ -e "$dir/.git" ] || { echo; echo "== $name: $dir is not a git checkout — skipped"; continue; }
  [ -n "$UP_COMMON" ] && [ "$(common_dir "$dir")" = "$UP_COMMON" ] && continue   # openwop-app itself, under another name
  sync_repo "$name" "$dir"
done < "$CONFIG"
