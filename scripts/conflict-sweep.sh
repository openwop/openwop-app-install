#!/usr/bin/env bash
# Put conflicting and stacked PRs back in the queue without waiting for their owners.
#
# WHY. A PR GitHub marks CONFLICTING, or one based on another PR's branch, can never
# be gated: merge-train refuses it, so it sits until a person notices. On
# 2026-11-30, 37 of 223 open PRs across six repos were stuck that way. The user
# decided (2026-11-30) that the release manager may push merges of the default
# branch onto other sessions' PR branches to unstick them.
#
# Per repo, each pass:
#   1. STACKS: an open PR based on another PR's branch is retargeted to the default
#      branch once that PR has MERGED (never by deleting the base branch: that
#      auto-closes the dependent PR, CLAUDE.md).
#   2. CONFLICTS: for each CONFLICTING, non-draft, same-repo PR, merge the default
#      branch into its head in a scratch worktree.
#        clean                      → push (a fast-forward of the PR branch)
#        only regenerable files     → regenerate, commit, push
#        anything else              → abort; report the conflicting files to the
#                                     owner on the bus (re pr-issue:<repo>#<n>)
#      Each (pr head, default tip) pair is tried once, so a hard conflict is not
#      re-reported every pass.
# Never-merge and bus-VOID PRs are left alone. Nothing here gates or merges: the
# drain gates the result like any other PR.
#
# Usage: scripts/conflict-sweep.sh [--repo name] [--dry-run]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
CONFIG="${OPENWOP_NIGHT_CONFIG:-$CFG/night-repos}"
STATE="$CFG/night-reports/conflict-sweep.tsv"
SCRATCH="$CFG/sweep"
LOG="$CFG/night-reports/conflict-sweep.log"
ONLY=""; DRY=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) ONLY="${2:?}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "conflict-sweep: unknown arg $1" >&2; exit 2 ;;
  esac
done
mkdir -p "$CFG/night-reports" "$SCRATCH"
touch "$STATE"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$LOG"; }
note() {  # note <repo> <pr> <text>
  [ "$DRY" -eq 1 ] && return 0
  node "$ROOT/scripts/lib/release-bus.mjs" note --from "${OPENWOP_SESSION_NAME:-conflict-sweep@$(hostname -s)}" \
    --to '*' --re "pr-issue:$1#$2" -- "$3" >/dev/null 2>&1 || true
}

# A conflicted path the repo can rebuild: path → command run from the repo root.
regen_for() {
  case "$1" in
    docs/FEATURE-DEPENDENCIES.md) [ -f scripts/gen-feature-deps.mjs ] && echo "node scripts/gen-feature-deps.mjs" ;;
  esac
}

excluded() {  # excluded <repo> <pr>
  local never
  # never-merge lines are "<repo>#<pr>" or "<pr>"; comment lines start with "#".
  never=" $(sed -n 's/^\([A-Za-z0-9_-]*#\{0,1\}[0-9][0-9]*\).*/\1/p' "$CFG/never-merge" 2>/dev/null | tr '\n' ' ') "
  case "$never" in *" $1#$2 "*|*" $2 "*) return 0 ;; esac
  [ -r "$CFG/requests.tsv" ] && awk -F'\t' -v r="$1" -v n="$2" '$1==r && $2==n {a=$3} END {exit !(a=="void")}' "$CFG/requests.tsv" && return 0
  return 1
}

while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  [ -e "$dir/.git" ] || continue
  git -C "$dir" fetch -q --prune origin 2>/dev/null || continue
  base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')
  [ -n "$base" ] || continue
  slug=$(git -C "$dir" remote get-url origin | sed -E 's#.*github\.com[:/]##; s#\.git$##')
  export GH_REPO="$slug"
  prs_json=$(gh pr list --repo "$slug" --state open --limit 200 \
    --json number,mergeable,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository 2>>"$LOG") || { say "$name: PR listing failed — skipped"; continue; }

  # 1. Stacks: retarget a PR whose base PR has merged.
  printf '%s' "$prs_json" | node -e '
    const p=JSON.parse(require("fs").readFileSync(0,"utf8"));
    for (const x of p) if (x.baseRefName !== process.argv[1] && !x.isDraft) console.log(x.number+"\t"+x.baseRefName);
  ' "$base" | while IFS=$'\t' read -r n pbase; do
    excluded "$name" "$n" && continue
    st=$(gh pr list --repo "$slug" --state all --head "$pbase" --limit 5 --json number,state \
      --jq '[.[]|select(.state=="MERGED")]|.[0].number // empty' 2>/dev/null)
    [ -n "$st" ] || continue
    say "$name: #$n is stacked on $pbase, whose PR #$st has MERGED — retargeting to $base"
    [ "$DRY" -eq 1 ] && continue
    if gh pr edit "$n" --repo "$slug" --base "$base" >/dev/null 2>>"$LOG"; then
      note "$name" "$n" "conflict-sweep: retargeted #$n from $pbase (merged as #$st) to $base; it is now in the merge queue. If GitHub shows conflicts, the next sweep will try to merge $base into it."
    else
      say "$name: retarget of #$n FAILED (see $LOG)"
    fi
  done

  # 2. Conflicts.
  main_tip=$(git -C "$dir" rev-parse "origin/$base")
  printf '%s' "$prs_json" | node -e '
    const p=JSON.parse(require("fs").readFileSync(0,"utf8"));
    for (const x of p) if (x.mergeable==="CONFLICTING" && !x.isDraft && x.baseRefName===process.argv[1])
      console.log([x.number,x.headRefName,x.headRefOid,x.isCrossRepository].join("\t"));
  ' "$base" | while IFS=$'\t' read -r n head sha cross; do
    excluded "$name" "$n" && { say "$name: #$n excluded (never-merge / bus VOID)"; continue; }
    if [ "$cross" = "true" ]; then say "$name: #$n is from a fork — cannot push; owner must merge $base"; continue; fi
    if grep -qx "$name	$n	$sha	$main_tip" "$STATE"; then continue; fi   # tried this exact pair
    [ "$DRY" -eq 1 ] || printf '%s\t%s\t%s\t%s\n' "$name" "$n" "$sha" "$main_tip" >> "$STATE"
    wt="$SCRATCH/$name-$n"
    git -C "$dir" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$wt"
    git -C "$dir" fetch -q origin "+refs/heads/$head:refs/remotes/origin/$head" 2>>"$LOG" || { say "$name: #$n head $head not fetchable"; continue; }
    git -C "$dir" worktree add -q --detach "$wt" "$sha" 2>>"$LOG" || { say "$name: #$n worktree failed"; continue; }
    (
      cd "$wt" || exit 1
      if git merge --no-edit --signoff -m "Merge $base into $head (conflict sweep)" "origin/$base" >>"$LOG" 2>&1; then
        echo CLEAN
        exit 0
      fi
      conflicted=$(git diff --name-only --diff-filter=U)
      unresolved=""
      for f in $conflicted; do
        cmd=$(regen_for "$f")
        if [ -n "$cmd" ]; then
          git checkout --theirs -- "$f" >/dev/null 2>&1   # take main's, then rebuild from the merged tree
        else
          unresolved="$unresolved $f"
        fi
      done
      if [ -n "$unresolved" ]; then
        git merge --abort >/dev/null 2>&1
        echo "CONFLICT$unresolved"
        exit 0
      fi
      for f in $conflicted; do
        cmd=$(regen_for "$f"); eval "$cmd" >>"$LOG" 2>&1 || { git merge --abort; echo "CONFLICT $f (regenerate failed)"; exit 0; }
        git add -- "$f"
      done
      git -c core.editor=true commit --no-edit --signoff >>"$LOG" 2>&1 || { git merge --abort; echo "CONFLICT (commit failed)"; exit 0; }
      echo "REGENERATED$(printf ' %s' $conflicted)"
    ) > "$wt.result" 2>>"$LOG"
    result=$(cat "$wt.result" 2>/dev/null); rm -f "$wt.result"
    case "$result" in
      CLEAN*|REGENERATED*)
        if [ "$DRY" -eq 1 ]; then say "$name: #$n would push ($result)";
        # A plain push is a fast-forward of the PR branch and fails if its owner
        # pushed meanwhile: then their newer head is tried on the next pass.
        elif git -C "$wt" push -q origin "HEAD:refs/heads/$head" 2>>"$LOG"; then
          say "$name: #$n merged $base into $head and pushed ($result)"
          note "$name" "$n" "conflict-sweep: #$n conflicted with $base. I merged $base into $head and pushed it (${result}). Pull before you push again. It is back in the merge queue; the gate decides the rest."
        else
          say "$name: #$n push refused (the owner pushed meanwhile?) — next pass"
        fi ;;
      CONFLICT*)
        files=${result#CONFLICT}
        say "$name: #$n needs a person:$files"
        note "$name" "$n" "conflict-sweep: #$n conflicts with $base in:$files. Not resolvable mechanically. Owner: merge origin/$base into $head, resolve those files, push. Until then it cannot be gated." ;;
      *) say "$name: #$n sweep produced no result (see $LOG)" ;;
    esac
    git -C "$dir" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$wt"
  done
done < "$CONFIG"
exit 0
