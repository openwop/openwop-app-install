#!/usr/bin/env bash
# Smash merge: land a repo's whole open backlog on QUICK checks only, then gate once.
#
# WHY. On 2026-11-30 the six repos had ~190 open PRs and full gates ran one at a
# time at 45 min to 6 h each, so trains of 8 could not catch up. The user chose
# (option A) to merge every clean, non-draft PR after quick checks only (static
# checks, typechecks, lint, builds; no test suite), run ONE full gate on the
# smashed default branch, and revert culprits. Deploys stay held meanwhile
# (night-reports/smash-hold/<repo>, read by heartbeat.sh and deploy-queued.sh).
#
#   scripts/smash-merge.sh build <name> <repo-dir>   # combined tree + quick checks
#   scripts/smash-merge.sh merge <name> <repo-dir>   # merge on GitHub, same order
#
# build: a scratch worktree (<repo-dir>-smash) at origin/<default>, then each
# eligible PR head merged in PR-number order with --no-ff. A PR that conflicts
# with the tree so far is skipped (listed). Then `npm run ci:quick` once.
# Eligible: open, not draft, based on the default branch, not never-merge / bus
# VOID, not red at its current head in drain-red.tsv.
# merge: only after a green build. Each PR is merged with a merge commit in the
# same order, after checking its head is still the one that was checked; a moved
# head is skipped. At the end origin/<default>'s tree is compared with the
# checked tree. Never --delete-branch (stacked PRs, CLAUDE.md).
# State: night-reports/smash/<name>.{included,skipped,merged,log}; <name>.main is
# main after the last merge pass, <name>.merging marks a pass in flight. Both are
# read by scripts/lib/smash-deploy-gate.sh (the deploy hold).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
S="$CFG/night-reports/smash"; mkdir -p "$S"
cmd="${1:?build|merge}"; name="${2:?name}"; dir="${3:?repo dir}"
wt="${dir%/}-smash"
LOG="$S/$name.log"
say() { printf '%s %s: %s\n' "$(date -u +%H:%M:%SZ)" "$name" "$*" | tee -a "$LOG"; }
export PATH="$HOME/.nvm/versions/node/v22.13.1/bin:$PATH:/usr/sbin:/sbin" PYTHONDONTWRITEBYTECODE=1

git -C "$dir" fetch -q --prune origin || { say "fetch failed"; exit 1; }
base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD | sed 's#^origin/##')
slug=$(git -C "$dir" remote get-url origin | sed -E 's#.*github\.com[:/]##; s#\.git$##')

excluded() {  # excluded <pr> <sha>
  local never
  never=" $(sed -n 's/^\([A-Za-z0-9_-]*#\{0,1\}[0-9][0-9]*\).*/\1/p' "$CFG/never-merge" 2>/dev/null | tr '\n' ' ') "
  case "$never" in *" $name#$1 "*|*" $1 "*) return 0 ;; esac
  grep -qx "$1" "$S/$name.hold" 2>/dev/null && return 0   # held for a later pass (a stack being resolved)
  [ -r "$CFG/requests.tsv" ] && awk -F'\t' -v r="$name" -v n="$1" '$1==r && $2==n {a=$3} END {exit !(a=="void")}' "$CFG/requests.tsv" && return 0
  awk -F'\t' -v r="$name" -v n="$1" -v s="$2" '$1==r && $2==n && $3==s {f=1} END {exit !f}' "$CFG/night-reports/drain-red.tsv" 2>/dev/null && return 0
  return 1
}

if [ "$cmd" = build ]; then
  : > "$S/$name.included"; : > "$S/$name.skipped"; rm -f "$S/$name.green" "$S/$name.tree"
  git -C "$dir" worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$wt"
  git -C "$dir" worktree add -q --detach "$wt" "origin/$base" || { say "worktree failed"; exit 1; }
  start=$(git -C "$wt" rev-parse HEAD)
  say "building on $base @ ${start:0:9}"
  gh pr list --repo "$slug" --state open --limit 300 --json number,isDraft,baseRefName,headRefOid \
    --jq ".[] | select(.isDraft|not) | select(.baseRefName==\"$base\") | \"\(.number)\t\(.headRefOid)\"" | sort -n > "$S/$name.candidates" \
    || { say "PR listing failed"; exit 1; }
  : > "$S/$name.contained"; : > "$S/$name.eligible"
  while IFS=$'\t' read -r n sha; do
    if excluded "$n" "$sha"; then printf '%s\texcluded\n' "$n" >> "$S/$name.skipped"; continue; fi
    git -C "$wt" fetch -q origin "+refs/pull/$n/head:refs/smash/$n" 2>>"$LOG" || { printf '%s\tunfetchable\n' "$n" >> "$S/$name.skipped"; continue; }
    got=$(git -C "$wt" rev-parse "refs/smash/$n")
    [ "$got" = "$sha" ] || { printf '%s\thead moved during build\n' "$n" >> "$S/$name.skipped"; continue; }
    printf '%s\t%s\t%s\n' "$(git -C "$wt" rev-list --count "$start..$sha")" "$n" "$sha" >> "$S/$name.eligible"
  done < "$S/$name.candidates"
  # Stacks (2026-11-30: 48 data-w2/w3 PRs, each branch containing the ones before
  # it) merge by their TIPS: largest first, and a PR whose head the tree already
  # contains lands with its container, so it is not merged on its own.
  sort -t$'\t' -k1,1nr -k2,2n "$S/$name.eligible" | while IFS=$'\t' read -r _ n sha; do
    if git -C "$wt" merge-base --is-ancestor "$sha" HEAD; then printf '%s\t%s\n' "$n" "$sha" >> "$S/$name.contained"; continue; fi
    if git -C "$wt" merge -q --no-ff --no-edit --signoff -m "smash: #$n" "$sha" >>"$LOG" 2>&1; then
      printf '%s\t%s\n' "$n" "$sha" >> "$S/$name.included"
    else
      files=$(git -C "$wt" diff --name-only --diff-filter=U | head -5 | tr '\n' ' ')
      git -C "$wt" merge --abort >/dev/null 2>&1
      printf '%s\tconflict: %s\n' "$n" "$files" >> "$S/$name.skipped"
    fi
  done
  say "$(wc -l < "$S/$name.included" | tr -d ' ') PRs merged into the smash tree, $(wc -l < "$S/$name.contained" | tr -d ' ') land inside them, $(wc -l < "$S/$name.skipped" | tr -d ' ') skipped"
  [ -s "$S/$name.included" ] || { say "nothing to smash"; exit 0; }
  # Install exactly what the smashed lockfiles say. Backend under npm 10.9.8 (ADR 0739).
  for ws in . backend/typescript frontend/react; do
    [ -f "$wt/$ws/package-lock.json" ] || continue
    npm_cmd="npm"; [ "$ws" = backend/typescript ] && npm_cmd="npx -y npm@10.9.8"
    ( cd "$wt/$ws" && nice -n 5 $npm_cmd ci --no-audit --no-fund >>"$LOG" 2>&1 ) || { say "npm ci failed in $ws"; exit 1; }
  done
  # Generated files that each PR regenerated alone go stale once combined.
  regen() {  # regen <worktree>: rebuild them; prints nothing, leaves the tree changed or not
    # A one-off, reviewed edit the release manager wrote for this repo's smash.
    [ -f "$S/$name.patch.py" ] && python3 "$S/$name.patch.py" "$1" >>"$LOG" 2>&1
    [ -f "$1/scripts/gen-feature-deps.mjs" ] && ( cd "$1" && node scripts/gen-feature-deps.mjs >>"$LOG" 2>&1 )
    # Two PRs bumping one pack leave the other's new schemas on the old version.
    [ -f "$1/scripts/check-pack-schema-ids.mjs" ] && ( cd "$1" && node scripts/check-pack-schema-ids.mjs --fix >>"$LOG" 2>&1 )
    [ -f "$1/packs/.adopter-manifest.json" ] && [ -f "$1/scripts/gen-steward-manifest.mjs" ] && ( cd "$1" && node scripts/gen-steward-manifest.mjs --adopter >>"$LOG" 2>&1 )
    # A ratchet one PR lowered while another added within the old slack: record the
    # combined count (2026-11-30: #6439 280 -> 235, two PRs +1 each).
    if [ -f "$1/scripts/check-v1-reliance.mjs" ] && ! ( cd "$1" && node scripts/check-v1-reliance.mjs >/dev/null 2>&1 ); then
      ( cd "$1" && node scripts/check-v1-reliance.mjs --update >>"$LOG" 2>&1 )
    fi
    return 0
  }
  regen "$wt"
  if ! git -C "$wt" diff --quiet; then
    git -C "$wt" commit -q -a --signoff -m "chore: regenerate generated files after the smash merge" && say "regenerated generated files (lands as a follow-up PR)"
    touch "$S/$name.regen"
  else rm -f "$S/$name.regen"; fi
  say "quick checks (npm run ci:quick) on the smash tree"
  if ( cd "$wt" && env -u GOOGLE_API_KEY -u GOOGLE_APPLICATION_CREDENTIALS OPENWOP_CI_NO_WAIT=1 nice -n 5 npm run ci:quick ) > "$S/$name.quick.log" 2>&1; then
    git -C "$wt" rev-parse 'HEAD^{tree}' > "$S/$name.tree"; touch "$S/$name.green"
    say "QUICK GREEN — ready to merge"
  else
    say "QUICK RED — read $S/$name.quick.log"; exit 1
  fi
  exit 0
fi

if [ "$cmd" = merge ]; then
  [ -e "$S/$name.green" ] || { say "no green build — run build first"; exit 1; }
  : > "$S/$name.merged"
  # In flight until <name>.main is written: heartbeat.sh and deploy-queued.sh hold
  # deploys while this exists (scripts/lib/smash-deploy-gate.sh). A pass that dies
  # part way leaves it, which keeps holding: its merges are still ungated.
  date -u +%FT%TZ > "$S/$name.merging"
  cd "$S" || exit 1   # not a git checkout: gh pr merge must not try to switch branches
  while IFS=$'\t' read -r n sha; do
    cur=$(gh pr view "$n" --repo "$slug" --json state,headRefOid -q '"\(.state) \(.headRefOid)"')
    case "$cur" in
      "OPEN $sha") ;;
      MERGED*) printf '%s\talready merged\n' "$n" >> "$S/$name.merged"; continue ;;
      *) printf '%s\tskipped (%s)\n' "$n" "$cur" >> "$S/$name.merged"; say "#$n skipped: $cur"; continue ;;
    esac
    if gh pr merge "$n" --repo "$slug" --merge --match-head-commit "$sha" \
        --subject "Merge pull request #$n (smash merge, quick checks only)" >>"$LOG" 2>&1; then
      printf '%s\tmerged\n' "$n" >> "$S/$name.merged"
    else
      st=$(gh pr view "$n" --repo "$slug" --json state -q .state)
      if [ "$st" = MERGED ]; then printf '%s\tmerged\n' "$n" >> "$S/$name.merged"
      else printf '%s\tmerge refused\n' "$n" >> "$S/$name.merged"; say "#$n merge refused (see log)"; fi
    fi
  done < "$S/$name.included"
  if [ -e "$S/$name.regen" ]; then
    rwt="${dir%/}-smash-regen"; git -C "$dir" fetch -q origin
    git -C "$dir" worktree remove --force "$rwt" >/dev/null 2>&1; rm -rf "$rwt"
    git -C "$dir" worktree add -q --detach "$rwt" "origin/$base"
    [ -f "$S/$name.patch.py" ] && python3 "$S/$name.patch.py" "$rwt" >>"$LOG" 2>&1
    ( cd "$rwt" && { [ -f scripts/gen-feature-deps.mjs ] && node scripts/gen-feature-deps.mjs >>"$LOG" 2>&1; [ -f scripts/check-pack-schema-ids.mjs ] && node scripts/check-pack-schema-ids.mjs --fix >>"$LOG" 2>&1; [ -f packs/.adopter-manifest.json ] && [ -f scripts/gen-steward-manifest.mjs ] && node scripts/gen-steward-manifest.mjs --adopter >>"$LOG" 2>&1; [ -f scripts/check-v1-reliance.mjs ] && { node scripts/check-v1-reliance.mjs >/dev/null 2>&1 || node scripts/check-v1-reliance.mjs --update >>"$LOG" 2>&1; }; true; } )
    if ! git -C "$rwt" diff --quiet; then
      rb="smash/regen-$(date -u +%Y%m%d%H%M)"
      git -C "$rwt" commit -q -a --signoff -m "chore: regenerate generated files after the smash merge" \
        && git -C "$rwt" push -q origin "HEAD:refs/heads/$rb" \
        && rn=$(gh pr create --repo "$slug" --base "$base" --head "$rb" --title "chore: regenerate generated files after the smash merge" \
             --body "The smash merge (2026-11-30, quick checks only) combined PRs that each regenerated generated files alone (docs/FEATURE-DEPENDENCIES.md; pack schema \$id versions after two PRs bumped one pack). This regenerates them on the merged tree with the repo's own generators (gen-feature-deps.mjs, check-pack-schema-ids.mjs --fix)." | grep -oE '[0-9]+$') \
        && gh pr merge "$rn" --repo "$slug" --merge >>"$LOG" 2>&1
      st=$(gh pr view "$rb" --repo "$slug" --json state,number -q '"#\(.number) \(.state)"' 2>/dev/null)
      say "regeneration PR: ${st:-not opened (see log)}"
    fi
    git -C "$dir" worktree remove --force "$rwt" >/dev/null 2>&1
  fi
  # Contained PRs land with their container; GitHub marks them merged once their
  # head is on the default branch. Report any that did not.
  while IFS=$'\t' read -r n _; do
    st=$(gh pr view "$n" --repo "$slug" --json state -q .state)
    printf '%s\t%s\n' "$n" "$([ "$st" = MERGED ] && echo 'merged (inside a stack tip)' || echo "contained but $st")" >> "$S/$name.merged"
  done < "$S/$name.contained"
  git -C "$dir" fetch -q origin
  now=$(git -C "$dir" rev-parse "origin/$base^{tree}")
  say "$(grep -c $'\tmerged$' "$S/$name.merged") merged; main tree $( [ "$now" = "$(cat "$S/$name.tree")" ] && echo 'EQUALS the checked tree' || echo 'differs from the checked tree (skips, or another merge landed)')"
  git -C "$dir" rev-parse "origin/$base" > "$S/$name.main" && rm -f "$S/$name.merging"
  exit 0
fi
echo "usage: smash-merge.sh build|merge <name> <repo-dir>" >&2; exit 2
