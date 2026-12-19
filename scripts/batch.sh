#!/usr/bin/env bash
# batch.sh — build several features on a BATCH BRANCH, then gate, merge and ship
# them together (ADR 0976).
#
#   scripts/batch.sh open   <name>                    # batch/<name> from origin/main
#   scripts/batch.sh merge  <name> <pr> [--accept-risk="<why>"]   # quick checks, then merge
#   scripts/batch.sh sync   <name>                    # merge origin/main into the batch
#   scripts/batch.sh status <name> [--json]           # what is in it, and what to do next
#   scripts/batch.sh close  <name>                    # ONE full gate; green → main; red → bisect
#   scripts/batch.sh bisect <name>                    # find (and revert) the merge that reds it
#   scripts/batch.sh auto   <name> [--dry-run]        # the integrator: ready PRs → sub-batches → trains
#
# WHY. A full gate is 15–45 minutes and one runs at a time, so features that
# build on each other wait on one gate each, in a queue. On a batch branch they
# merge into each other after QUICK checks only (`npm run ci:quick`: the static
# checks, typechecks, lint and builds, no test suite), and the whole batch is
# gated ONCE, at close. This is the integration-branch model (Linux's merge
# window, git-flow's develop, Perl's smoke-me branches); see ADR 0976.
#
# BUILT TO BE DRIVEN BY AN AGENT (Claude Code, Codex, Cursor …). The procedure
# is the `batch` skill (.claude/skills/batch/SKILL.md, mirrored to
# .agents/skills/). Every stop prints a `next:` line saying what to do;
# `status --json` is the machine-readable state, with its own `next`. Where a
# call needs JUDGMENT, the script asks for it explicitly instead of guessing: a
# PR that touches what quick checks cannot vouch for (lockfiles, the gate's own
# scripts, migrations, vendored schemas, very wide diffs) is refused until the
# agent re-runs with --accept-risk="<reason>", and that reason is posted on the
# PR. A red close leaves a FAILURE PACKET (culprit, diff, the red gate's failing
# lines) under <git-common-dir>/batch/<name>/, also posted on the PR, so the
# agent that fixes it starts from the evidence.
#
# WHAT IT NEVER DOES.
#   - It never touches main except through merge-train.sh, so main stays gated:
#     the batch lands as one PR, with the train's own tree check.
#   - It never deploys. A deploy is a release-queue slot; close prints the step.
#   - It never deletes a branch another open PR is based on (CLAUDE.md).
#
# A RED CLOSE BISECTS. The batch's first-parent commits are probed one gate at a
# time (merge-train.sh --gate-ref: origin/main plus that commit), about log2(N)
# gates. A feature merge found to red it is REVERTED on the batch (Firefox's
# backout rule: revert, don't fix forward), its PR is told why, and close runs
# again, up to OPENWOP_BATCH_CLOSE_ROUNDS (default 2) times.
#
# The bisection assumes origin/main is green, so it PROBES that first (one gate,
# reused while main stays at the same commit): a red main is reported as main's,
# and no feature is reverted for it. Every claimed command, quick check, gate and
# probe is timed into <git-common-dir>/batch/<name>/timing.tsv (ADR 0976 P2), so a
# batch can be compared with merge-train runs.
#
# OPENWOP_BATCH_MAX (default 10) caps the features in one batch: if each PR has a
# 10% chance of being red, a batch of 10 is red about 65% of the time.
set -euo pipefail

usage() { sed -n '5,11p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
CMD="${1:-}"; NAME="${2:-}"
[ -n "$CMD" ] && [ -n "$NAME" ] || usage
case "$NAME" in *[!a-z0-9-]*|-*) echo "batch: name must be lowercase letters, digits and dashes: $NAME" >&2; exit 2 ;; esac
PR=""; JSON=0; ACCEPT=""; DRY=0
for a in "${@:3}"; do
  case "$a" in
    --json) JSON=1 ;;
    --dry-run) DRY=1 ;;
    --accept-risk=*) ACCEPT="${a#--accept-risk=}" ;;
    ''|*[!0-9]*) echo "batch: unexpected argument: $a" >&2; usage ;;
    *) PR="$a" ;;
  esac
done
BRANCH="batch/$NAME"
MAX="${OPENWOP_BATCH_MAX:-10}"
ROUNDS="${OPENWOP_BATCH_CLOSE_ROUNDS:-2}"
WIDE="${OPENWOP_BATCH_WIDE_FILES:-60}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMON="$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON")"
# One persistent worktree per batch, beside the main checkout, so its
# node_modules survive between merges (an install is minutes).
BWT="${OPENWOP_BATCH_DIR:-$(dirname "$MAIN_CHECKOUT")/$(basename "$MAIN_CHECKOUT")-batch-$NAME}"
LOCK="${MAIN_CHECKOUT}-batch-$NAME.lock"
# Logs and failure packets: in the git common dir, shared by every worktree, never committed.
PKT="$COMMON/batch/$NAME"

say() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }
# die <what happened> [<what to do next>] — the second line is for the agent driving this.
die() { echo "batch: $1" >&2; [ -z "${2:-}" ] || echo "next: $2" >&2; exit 1; }
G() { git -C "$ROOT" "$@"; }
# mark <phase> <start|end> [<detail>] — one row of $PKT/timing.tsv (ADR 0976 P2).
mark() {
  mkdir -p "$PKT" 2>/dev/null || return 0
  [ -s "$PKT/timing.tsv" ] || printf 'utc\tepoch\tphase\tevent\tdetail\n' > "$PKT/timing.tsv"
  printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date +%s)" "$1" "$2" "${3:-}" >> "$PKT/timing.tsv" || true
}
W() { git -C "$BWT" "$@"; }

# ── one command per batch at a time: they share the batch worktree ───────────
claim() {
  local pid=""
  if ! mkdir "$LOCK" 2>/dev/null; then
    read -r pid < "$LOCK/owner" 2>/dev/null || true
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      die "another batch command holds $BRANCH (pid $pid: $(sed -n 2p "$LOCK/owner" 2>/dev/null))." "wait for it to finish, then run this again"
    fi
    rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || die "lost the race for $LOCK" "run this again"
  fi
  printf '%s\n%s\n' "$$" "$CMD $NAME${PR:+ $PR}" > "$LOCK/owner"
  mark "$CMD" start "${PR:+pr=$PR}"
  trap 'rc=$?; mark "$CMD" end "${PR:+pr=$PR }rc=$rc"; rm -rf "$LOCK"' EXIT
}

remote_tip() { G fetch -q origin; G rev-parse --verify -q "origin/$BRANCH" || die "no branch $BRANCH on origin" "scripts/batch.sh open $NAME"; }

# The batch worktree, detached at the batch's tip, clean.
checkout_tip() {
  local tip; tip="$(remote_tip)"
  if [ ! -d "$BWT" ]; then
    say "creating the batch worktree at $BWT"
    G worktree add -q --detach "$BWT" "$tip"
  fi
  [ -z "$(W status --porcelain)" ] || die "$BWT has uncommitted changes — not touching it" "commit or move those changes; this worktree belongs to batch.sh"
  W fetch -q origin
  W checkout -q --detach "$tip"
}

needs_install() {
  local d="$BWT/$1"
  [ -d "$d/node_modules" ] || return 0
  [ "$d/package-lock.json" -nt "$d/node_modules/.package-lock.json" ] || return 1
  [ "$(cat "$d/node_modules/.openwop-ci-lock-sha" 2>/dev/null)" != "$(shasum -a 256 "$d/package-lock.json" | cut -d' ' -f1)" ]
}
quick_check() {
  # npm 10.9.8 for the backend, never the local npm (CLAUDE.md, ADR 0739).
  if needs_install backend/typescript; then ( cd "$BWT/backend/typescript" && npx -y npm@10.9.8 ci ); fi
  if needs_install frontend/react; then ( cd "$BWT/frontend/react" && npm ci ); fi
  if [ ! -d "$BWT/node_modules" ] && [ -f "$BWT/package-lock.json" ]; then ( cd "$BWT" && npm ci ); fi
  say "quick checks on $(W rev-parse --short HEAD) (statics, typechecks, lint, builds; no suite)"
  local rc=0
  mark quick start "$(W rev-parse --short HEAD)"
  ( cd "$BWT" && npm run ci:quick ) || rc=$?
  mark quick end "rc=$rc"
  return "$rc"
}

# What quick checks cannot vouch for. Prints one reason per line; empty = low risk.
# The agent decides what to do with a non-empty answer (the skill's rubric).
# The rule list lives in ONE place, scripts/lib/risk-rules.mjs, which the review
# lane (scripts/review-lane.mjs, ADR 1169 F4) reads too.
risk_reasons() { # risk_reasons <base> <head>
  local files
  files="$(W diff --name-only "$1" "$2")"
  printf '%s\n' "$files" | node "$ROOT/scripts/lib/risk-rules.mjs" reasons --lane batch --wide "$WIDE"
}
# review_risk_of_files < <one changed path per line> — the REVIEW lane of the same
# module: the batch rules plus the security areas (auth, erasure-tenant, payments,
# egress, secrets, the test recorder, the approval gate). batch.sh auto requires local/review=success for any hit (ADR 1169 F2a/F4).
review_risk_of_files() {
  node "$ROOT/scripts/lib/risk-rules.mjs" reasons --lane review --wide "$WIDE"
}

# First-parent commits of the batch, oldest first: "<sha> <subject>".
commits() { local tip; tip="$(remote_tip)"; G log --first-parent --reverse --format='%H %s' "$(G merge-base origin/main "$tip")..$tip"; }
# Net features: feature merges minus their reverts.
feature_count() {
  local m r
  m="$(commits | grep -c ' Merge pull request #' || true)"
  r="$(commits | grep -c ' Revert "Merge pull request #' || true)"
  echo $(( m - r ))
}
# Open PRs based on the batch, as "#5 #6" (empty when none).
open_children() { gh pr list --base "$BRANCH" --state open --json number --jq '.[].number' | sed 's/^/#/' | paste -sd' ' -; }
batch_pr() { gh pr list --head "$BRANCH" --base main --state open --json number --jq '.[0].number // empty'; }

cmd_open() {
  G fetch -q origin
  G rev-parse --verify -q "origin/$BRANCH" >/dev/null && die "$BRANCH already exists on origin" "scripts/batch.sh status $NAME"
  G push -q --no-verify origin "origin/main:refs/heads/$BRANCH"
  say "opened $BRANCH at $(G rev-parse --short origin/main)"
  echo "next: open feature PRs with 'gh pr create --base $BRANCH', then 'scripts/batch.sh merge $NAME <pr>' for each"
}

cmd_merge() {
  local info state base head oid draft tested landed risk
  [ -n "$PR" ] || die "usage: scripts/batch.sh merge $NAME <pr>" "name the PR to merge"
  claim
  [ "$(feature_count)" -lt "$MAX" ] || die "$BRANCH already holds $MAX features (OPENWOP_BATCH_MAX)." "close this batch (scripts/batch.sh close $NAME; it queues in the heavy slot by itself), or open another batch for #$PR"
  info="$(gh pr view "$PR" --json state,baseRefName,headRefName,headRefOid,isDraft --jq '[.state,.baseRefName,.headRefName,.headRefOid,(.isDraft|tostring)]|@tsv')"
  IFS=$'\t' read -r state base head oid draft <<< "$info"
  [ "$state" = OPEN ] || die "#$PR is $state, not OPEN" "scripts/batch.sh status $NAME"
  [ "$draft" != true ] || die "#$PR is a draft" "mark it ready (gh pr ready $PR) when it is, then merge again"
  [ "$base" = main ] || [ "$base" = "$BRANCH" ] || die "#$PR targets '$base', not $BRANCH or main" "gh pr edit $PR --base $BRANCH (do not stack PRs on each other)"
  checkout_tip
  W fetch -q origin "$head"
  [ "$(W rev-parse "origin/$head")" = "$oid" ] || die "#$PR head moved while fetching" "run this again"
  risk="$(risk_reasons "$(W merge-base HEAD "$oid")" "$oid")"
  if [ -n "$risk" ]; then
    say "risk: quick checks cannot vouch for #$PR"
    printf '%s\n' "$risk" | sed 's/^/  - /'
    [ -n "$ACCEPT" ] || die "#$PR needs a judgment before it merges on quick checks only." \
      "read the diff against the batch skill's rubric. If it is safe here, re-run with --accept-risk=\"<one-line reason>\"; if not, gate it on its own: scripts/merge-train.sh $PR"
  fi
  W merge -q --no-ff --no-edit -m "batch($NAME): check #$PR" "$oid" || { W merge --abort || true; die "#$PR does not merge cleanly into $BRANCH" "rebase #$PR onto origin/$BRANCH, push, and merge again"; }
  tested="$(W rev-parse 'HEAD^{tree}')"
  quick_check || die "quick checks RED for #$PR on $BRANCH — nothing merged, #$PR left as it was" "fix the failures printed above on #$PR's branch (they are lint, type or build errors, not tests), push, and merge again"
  # Retargeted only now, so a PR the quick checks refuse is left where it was.
  if [ "$base" = main ]; then
    say "retargeting #$PR from main to $BRANCH"
    gh pr edit "$PR" --base "$BRANCH" >/dev/null
  fi
  say "merging #$PR into $BRANCH"
  # --match-head-commit: merge the head the quick checks saw, or nothing (ADR 0976 P2).
  gh pr merge "$PR" --merge --match-head-commit "$oid" >/dev/null 2>&1 || true   # its exit code is not the result (CLAUDE.md)
  if [ "$(gh pr view "$PR" --json state --jq .state)" != MERGED ]; then
    if [ "$base" = main ]; then gh pr edit "$PR" --base main >/dev/null 2>&1 || true; fi
    die "#$PR is not MERGED: its head moved after the quick checks passed ${oid:0:9}, or GitHub refused the merge${base:+ (left against $base)}" "gh pr view $PR; if it has new commits, merge again so they are checked"
  fi
  if [ -n "$risk" ]; then
    gh pr comment "$PR" --body "$(printf 'Merged into `%s` on quick checks only, with the risk accepted (ADR 0976):\n\n> %s\n\nFlagged:\n%s\n' "$BRANCH" "$ACCEPT" "$(printf '%s\n' "$risk" | sed 's/^/- /')")" >/dev/null 2>&1 || true
  fi
  landed="$(G rev-parse "$(remote_tip)^{tree}")"
  if [ "$landed" = "$tested" ]; then
    echo "merged #$PR; $BRANCH's tree is the tree the quick checks passed"
  else
    echo "batch: merged #$PR, but $BRANCH moved meanwhile, so its tree is not the one checked. The close gate checks it." >&2
  fi
  echo "$BRANCH: $(feature_count)/$MAX features"
  echo "next: merge the next feature PR, or run scripts/batch.sh close $NAME (it queues in the heavy slot by itself)"
}

# Merge origin/main into the batch (quick checks, then push). No-op when current.
do_sync() {
  checkout_tip
  local main; main="$(G rev-parse origin/main)"
  if W merge-base --is-ancestor "$main" HEAD; then echo "$BRANCH already contains origin/main ${main:0:9}"; return 0; fi
  W merge -q --no-ff --no-edit -m "batch($NAME): sync origin/main ${main:0:9}" "$main" || { W merge --abort || true; die "origin/main does not merge cleanly into $BRANCH" "open a PR against $BRANCH that merges origin/main and resolves the conflicts, merge it with scripts/batch.sh merge, then sync again"; }
  quick_check || die "quick checks RED after syncing origin/main into $BRANCH — nothing pushed" "the batch and main disagree; fix it in a PR against $BRANCH (the errors are above)"
  W push -q --no-verify origin "HEAD:refs/heads/$BRANCH" || die "push to $BRANCH refused (it moved?)" "run sync again"
  say "synced: $BRANCH now contains origin/main ${main:0:9}"
}
cmd_sync() { claim; do_sync; }

# The next step, as one line, from the batch's state.
next_step() { # next_step <features> <behind> <open> <batch pr>
  if [ -n "$3" ]; then echo "merge or retarget the open PRs against $BRANCH ($3): scripts/batch.sh merge $NAME <pr>"
  elif [ "$1" -eq 0 ]; then echo "open feature PRs with 'gh pr create --base $BRANCH' and merge them with scripts/batch.sh merge $NAME <pr>"
  elif [ "$2" -gt 0 ]; then echo "scripts/batch.sh sync $NAME (it is $2 commit(s) behind main)"
  else echo "when the batch is complete: scripts/batch.sh close $NAME (it queues in the heavy slot by itself)"; fi
}

cmd_status() {
  local tip n behind open bpr next
  # An integrator name (batch.sh auto) has a plan and no batch branch.
  if [ -f "$PKT/plan.json" ] && ! G rev-parse -q --verify "origin/$BRANCH" >/dev/null; then
    if [ "$JSON" -eq 1 ]; then jq --slurpfile st "$AUTO_STATE" '. + {state: $st[0]}' "$PKT/plan.json"; else print_plan; fi
    return 0
  fi
  tip="$(remote_tip)"; n="$(feature_count)"; behind="$(G rev-list --count "$tip..origin/main")"
  open="$(open_children)"; bpr="$(batch_pr)"
  next="$(next_step "$n" "$behind" "$open" "$bpr")"
  if [ "$JSON" -eq 1 ]; then
    commits | jq -R -s --arg branch "$BRANCH" --arg tip "$tip" --argjson n "$n" --argjson max "$MAX" \
      --argjson behind "$behind" --arg open "$open" --arg bpr "$bpr" --arg next "$next" --arg packets "$PKT" '
      {branch:$branch, tip:$tip, features:$n, max:$max, behindMain:$behind,
       commits:[split("\n")[]|select(length>0)|{sha:.[0:40], subject:.[41:],
                pr:([.[41:]|capture("^Merge pull request #(?<n>[0-9]+)").n|tonumber]|first)}],
       openPRs:[$open|scan("[0-9]+")|tonumber], batchPR:(try ($bpr|tonumber) catch null),
       packets:$packets, next:$next}'
    return 0
  fi
  echo "$BRANCH at ${tip:0:9}: $n/$MAX features, $behind commit(s) behind origin/main"
  commits | sed 's/^\([0-9a-f]\{9\}\)[0-9a-f]* /  \1 /'
  [ -z "$open" ] || echo "open PRs against it: $open"
  [ -z "$bpr" ] || echo "batch PR: #$bpr"
  echo "next: $next"
}

# Probe each first-parent commit with one gate; find the first red one. Each
# probe's log is kept as $PKT/probe-<sha>.log for the failure packet.
# Prints "<sha> <subject>" of the culprit, or nothing (exit 1) when none is red.
find_culprit() {
  local list=() line lo=0 hi mid sha
  while IFS= read -r line; do list+=("$line"); done < <(commits)
  hi=${#list[@]}   # list[hi-1] is the tip, which the close gate saw red
  [ "$hi" -gt 0 ] || return 1
  baseline_green || return 2   # lo=0 means "origin/main alone is green": check it
  while [ $((hi - lo)) -gt 1 ]; do
    mid=$(( (lo + hi) / 2 ))
    sha="${list[mid-1]%% *}"
    say "bisect: probing ${sha:0:9} (${mid} of ${#list[@]}) — one full gate" >&2
    if probe "$sha"; then lo=$mid; else hi=$mid; fi
  done
  echo "${list[hi-1]}"
}

# probe <sha> — one full gate of origin/main plus <sha>, timed; log kept for the packet.
probe() {
  local rc=0
  mark probe start "${1:0:9}"
  bash "$ROOT/scripts/merge-train.sh" "--gate-ref=$1" 2>&1 | tee "$PKT/probe-$1.log" >&2 || rc=${PIPESTATUS[0]}
  mark probe end "${1:0:9} rc=$rc"
  return "$rc"
}

# baseline_green — is origin/main green on its own? The bisection blames the first
# red commit, so without this a red main is pinned on the batch's first feature.
# One gate per main commit: a green result is kept as $PKT/baseline-<sha>.green.
baseline_green() {
  local main; G fetch -q origin; main="$(G rev-parse origin/main)"
  [ -f "$PKT/baseline-$main.green" ] && return 0
  say "bisect: probing origin/main ${main:0:9} alone first — one full gate" >&2
  if probe "$main"; then : > "$PKT/baseline-$main.green"; return 0; fi
  echo "${main:0:9}" > "$PKT/baseline-red"
  return 1
}
# Explain a find_culprit failure: rc 2 = main is red, else nothing reproduced.
no_culprit() { # no_culprit <rc> <log to read>
  if [ "$1" -eq 2 ]; then
    die "origin/main itself is red at $(cat "$PKT/baseline-red" 2>/dev/null) — not the batch's fault, so nothing was reverted." "main must be fixed by its owner first (log: $PKT/probe-$(G rev-parse origin/main).log); then close again"
  fi
  die "no commit on $BRANCH is red on its own — the red was not reproducible (a flake?)." "read $2; if it is a known flake, close again to re-gate"
}

# The lines of a gate log an agent needs first: failures, then the end.
failure_lines() { # failure_lines <log>
  { grep -E '(FAIL|✗|×|AssertionError|Error:|error TS[0-9]+|RED|MISS)' "$1" | head -60; echo '…'; tail -25 "$1"; } 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g'
}

# Write the failure packet for a culprit: what an agent needs to fix it.
write_packet() { # write_packet <sha> <pr> <subject> → path
  local sha="$1" pr="$2" log="$PKT/probe-$1.log" p="$PKT/red-${2:-${1:0:9}}.md"
  [ -f "$log" ] || log="$PKT/close.log"   # the tip itself: the close gate saw it red
  {
    echo "# Red in batch \`$BRANCH\`: ${pr:+#$pr }(${sha:0:9})"
    echo
    echo "Bisection found the first red commit on the batch: \`$3\`."
    echo "Gated as origin/main plus that commit (ADR 0976). Full log: \`$log\`."
    echo
    echo "## What it changed"
    echo '```'
    G diff --stat "$sha^1" "$sha" | tail -40
    echo '```'
    echo
    echo "## Failing lines of the red gate"
    echo '```'
    failure_lines "$log"
    echo '```'
    echo
    echo "## To fix"
    echo "1. Read the failures above, then the full log. A Tracegate MISS is a recorder bug, not this PR's (CLAUDE.md)."
    echo "2. Reproduce one failing test alone on a branch from origin/$BRANCH (the change is reverted there)."
    echo "3. Fix it, open a new PR against \`$BRANCH\`, and merge it with \`scripts/batch.sh merge $NAME <pr>\`."
  } > "$p"
  echo "$p"
}

# Revert the culprit on the batch and tell its PR. Returns 1 if it is not a feature merge.
revert_culprit() {
  local sha="${1%% *}" subj="${1#* }" pr packet
  pr="$(sed -n 's/^Merge pull request #\([0-9]*\) .*/\1/p' <<< "$subj")"
  packet="$(write_packet "$sha" "$pr" "$subj")"
  echo "failure packet: $packet"
  if [ -z "$pr" ]; then
    echo "batch: the first red commit is not a feature merge: ${sha:0:9} $subj" >&2
    echo "next: it is a sync with main or a direct commit, so two changes disagree. Read $packet, fix it in a PR against $BRANCH, merge that, then close again." >&2
    return 1
  fi
  checkout_tip
  W revert --no-edit -m 1 "$sha" >/dev/null || { W revert --abort || true; echo "batch: #$pr does not revert cleanly — later features build on it." >&2; echo "next: fix forward: read $packet, fix it in a PR against $BRANCH, merge that, then close again." >&2; return 1; }
  quick_check || { echo "batch: quick checks RED after reverting #$pr — not pushed" >&2; echo "next: later features depend on #$pr; fix forward from $packet in a PR against $BRANCH." >&2; return 1; }
  W push -q --no-verify origin "HEAD:refs/heads/$BRANCH" || { echo "batch: push to $BRANCH refused" >&2; echo "next: scripts/batch.sh bisect $NAME" >&2; return 1; }
  gh pr comment "$pr" --body "$(printf 'Reverted from `%s` (ADR 0976): the batch'"'"'s close gate was red, and bisection found the first red commit to be this PR'"'"'s merge (%s). Fix it and open a new PR against `%s` (or `main`).\n\n<details><summary>Failure packet</summary>\n\n%s\n\n</details>\n' "$BRANCH" "${sha:0:9}" "$BRANCH" "$(cat "$packet")")" >/dev/null 2>&1 || true
  say "reverted #$pr from $BRANCH"
}

cmd_bisect() {
  claim
  mkdir -p "$PKT"
  local c rc=0; c="$(find_culprit)" || rc=$?
  [ "$rc" -eq 0 ] || no_culprit "$rc" "the red gate's log"
  revert_culprit "$c" || exit 1
}

# The last close's wall time and full-gate count, from timing.tsv.
timing_summary() {
  awk -F'\t' -v now="$(date +%s)" '
    $3=="close" && $4=="start" { t=$2; g=0 }
    ($3=="gate" || $3=="probe") && $4=="start" { g++ }
    END { if (t) printf "timing: close took %ds over %d full gate(s)\n", now-t, g }' "$PKT/timing.tsv" 2>/dev/null || true
  echo "  per-phase rows: $PKT/timing.tsv"
}

cmd_close() {
  factory_check "batch.sh close"
  claim
  mkdir -p "$PKT"
  local open bpr rc round=0 c
  open="$(open_children)"
  [ -z "$open" ] || die "PRs still target $BRANCH: $open." "merge them (scripts/batch.sh merge $NAME <pr>) or retarget them to main (gh pr edit <pr> --base main), then close again"
  [ "$(feature_count)" -gt 0 ] || die "$BRANCH has no features to land" "merge feature PRs into it first, or delete the branch if it is abandoned"
  do_sync
  while :; do
    bpr="$(batch_pr)"
    if [ -z "$bpr" ]; then
      bpr="$(gh pr create --base main --head "$BRANCH" --title "batch: $NAME" \
        --body "$(printf 'Batch branch `%s` (ADR 0976): feature PRs merged after quick checks only, gated here once.\n\n%s\n' "$BRANCH" "$(commits | sed 's/^[0-9a-f]* /- /')")" | sed -n 's|.*/pull/\([0-9]*\).*|\1|p')"
      [ -n "$bpr" ] || die "could not open the batch PR" "gh pr create --base main --head $BRANCH, then close again"
    fi
    say "closing $BRANCH through the merge train as #$bpr"
    mark gate start "round=$round pr=$bpr features=$(feature_count)"
    rc=0; bash "$ROOT/scripts/merge-train.sh" "$bpr" 2>&1 | tee "$PKT/close.log" || rc=${PIPESTATUS[0]}
    mark gate end "round=$round rc=$rc"
    if [ "$rc" -eq 0 ]; then
      [ "$(gh pr view "$bpr" --json state --jq .state)" = MERGED ] || die "the train was green but #$bpr is not MERGED" "gh pr view $bpr; do not merge by hand unless main is still the tree the train gated"
      # A PR opened against the batch during the gate would be auto-closed for good
      # by deleting its base (CLAUDE.md). Keep the branch and say so.
      open="$(open_children)"
      if [ -n "$open" ]; then
        echo "batch: NOT deleting $BRANCH: PRs opened against it during the gate still target it ($open). Deleting their base would close them for good." >&2
        echo "next: retarget each to main (gh pr edit <pr> --base main), check its diff, then: git push --no-verify origin --delete $BRANCH" >&2
      else
        G push -q --no-verify origin --delete "$BRANCH" 2>/dev/null || echo "batch: could not delete $BRANCH on origin — delete it by hand" >&2
      fi
      say "batch $NAME landed on main as #$bpr ($(G rev-parse --short origin/main))"
      timing_summary
      echo "next: deploying is a release-queue slot (scripts/deploy.sh from a clean origin/main worktree, DEPLOY.md); then remove $BWT and run npm run packs:prune"
      return 0
    fi
    grep -q 'RED, left open:' "$PKT/close.log" || die "the train failed for another reason (above) — nothing was bisected" "read $PKT/close.log; if main moved or a lock was held, close again"
    round=$((round + 1))
    [ "$round" -le "$ROUNDS" ] || die "still red after $ROUNDS bisect round(s) — stopping (OPENWOP_BATCH_CLOSE_ROUNDS)" "read the packets in $PKT and $PKT/close.log; fix in PRs against $BRANCH, then close again"
    say "close gate RED — bisecting $BRANCH (round $round of $ROUNDS)"
    rc=0; c="$(find_culprit)" || rc=$?
    [ "$rc" -eq 0 ] || no_culprit "$rc" "$PKT/close.log"
    revert_culprit "$c" || exit 1
    [ "$(feature_count)" -gt 0 ] || die "every feature on $BRANCH has been reverted — nothing to land" "read the packets in $PKT"
  done
}

# ══ The integrator: batch.sh auto (ADR 1169 F2a, F3, F7) ═════════════════════
# `auto <name>` takes every open, non-draft PR against main whose CURRENT head has
# the commit status local/pr-bar = success (the per-PR bar, ADR 1166 D9.2) and no
# `hold` or `needs-human` label. A PR that scripts/lib/risk-rules.mjs flags in its
# REVIEW lane (the --accept-risk rubric plus the security areas) also needs
# local/review = success (ADR 1169 F4). It partitions them into sub-batches by footprint
# (scripts/lib/batch-auto-plan.mjs: PRs that share an area gate together), writes
# the plan to <git-common-dir>/batch/<name>/plan.json (`status <name> --json`
# reads it), and runs merge-train.sh on the first sub-batch. merge-train bisects a
# red itself and merges the green rest. Then it re-plans on the new main and runs
# the next sub-batch, until nothing is ready (OPENWOP_BATCH_AUTO_ROUNDS caps one
# run, default 20). `--dry-run` writes the plan and prints the commands only.
#
# The CAP on a sub-batch adapts: 25 at first, halved after a red, +5 after a green
# (5..50). It lives in auto-state.json beside the plan, with tonight's attempts.
#
# A RED CULPRIT gets a FIX REQUEST (F3): a bus note, re "fix-request <repo>#<pr>",
# to the PR's owner session (a `Session: <name>` line in the PR body) or to `*`,
# carrying the head sha, the failure packet, the failing tests and the attempt.
# At most OPENWOP_BATCH_FIX_ATTEMPTS (default 2) per PR per night (the night is
# the ET date twelve hours ago); the next red labels it `needs-human` and leaves
# it out for the rest of the night. A PR stays out while its head is the one that
# was red, so an unfixed PR is not re-gated every pass; a push puts it back.
# A MACHINE-shaped red (a timeout or memory signature, and nothing the gate's own
# recheck re-ran alone failed) is re-run once, alone, with no fix request.
#
# It never merges except through merge-train.sh, never deploys, and refuses to
# start, or to start its next sub-batch, while the user's off switch is set
# (scripts/factory-switch.sh, F7).
AUTO_STATE="$PKT/auto-state.json"
FIX_MAX="${OPENWOP_BATCH_FIX_ATTEMPTS:-2}"
AUTO_ROUNDS="${OPENWOP_BATCH_AUTO_ROUNDS:-20}"
PLANNER="$ROOT/scripts/lib/batch-auto-plan.mjs"
LAST_LOG=""
REPO_SLUG=""
# What a red caused by the machine, not the code, looks like in a gate log.
MACHINE_RE='JavaScript heap out of memory|ENOMEM|Allocation failed - JavaScript|Timeout waiting for worker|Failed to start (forks|threads) worker|Killed: 9|exit code 137|SIGKILL'

# factory_check <what> — the user's off switch (F7). Paused: refuse with its message, exit 3.
factory_check() {
  [ -f "$ROOT/scripts/factory-switch.sh" ] || return 0
  bash "$ROOT/scripts/factory-switch.sh" check "$1" || exit 3
}

# bus_note <to> <re> <text> — advisory; never fails the caller. release-bus.mjs
# refuses a note that looks like it carries a credential. OPENWOP_FACTORY_BUS_CMD
# replaces the bus command (the tests' stub).
bus_note() {
  if [ -n "${OPENWOP_FACTORY_BUS_CMD:-}" ]; then
    $OPENWOP_FACTORY_BUS_CMD note --to "$1" --re "$2" -- "$3" >&2 2>&1 || true
  elif [ "${OPENWOP_RELEASE_BUS:-on}" != off ] && command -v node >/dev/null 2>&1; then
    node "$ROOT/scripts/lib/release-bus.mjs" note --to "$1" --re "$2" -- "$3" >&2 2>&1 || true
  fi
  return 0
}

# The night a red belongs to: the ET date twelve hours ago, so 23:00 and 05:00 ET
# are the same night. OPENWOP_BATCH_NIGHT overrides it (tests).
night_key() {
  [ -z "${OPENWOP_BATCH_NIGHT:-}" ] || { echo "$OPENWOP_BATCH_NIGHT"; return 0; }
  local t=$(( $(date +%s) - 43200 ))
  TZ=America/New_York date -r "$t" +%F 2>/dev/null || TZ=America/New_York date -d "@$t" +%F
}

st() { jq -r "$@" "$AUTO_STATE"; }
st_set() { # st_set '<jq filter>' [jq args…]
  local f="$1"; shift
  jq "$@" "$f" "$AUTO_STATE" > "$AUTO_STATE.tmp" && mv "$AUTO_STATE.tmp" "$AUTO_STATE"
}
state_init() {
  mkdir -p "$PKT"
  [ -s "$AUTO_STATE" ] || printf '{"cap":%s,"night":"","attempts":{},"redHeads":{},"conflictHeads":{},"reruns":{},"needsHuman":[],"history":[]}\n' "${OPENWOP_BATCH_AUTO_CAP_START:-25}" > "$AUTO_STATE"
  local n; n="$(night_key)"
  if [ "$(st .night)" != "$n" ]; then
    # A new night: fresh attempts. The cap carries over; a needs-human LABEL stays until a person removes it.
    st_set '.night=$n | .attempts={} | .redHeads={} | .conflictHeads={} | .reruns={} | .needsHuman=[]' --arg n "$n"
  fi
}
cap_after() { # cap_after green|red
  local c; c="$(node "$PLANNER" cap "$(st .cap)" "$1")"
  st_set '.cap=$c' --argjson c "$c"
}
record() { # record <round> <prs> <result>
  st_set '.history += [{at: $at, round: $r, prs: $p, result: $res, cap: .cap}] | .history |= .[-50:]' \
    --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg r "$1" --arg p "$2" --arg res "$3"
}

# ctx_state <context> <sha> — that commit status's state, or empty.
ctx_state() {
  gh api "repos/{owner}/{repo}/commits/$2/status" --jq "[.statuses[] | select(.context == \"$1\")][0].state // empty" 2>/dev/null || true
}
repo_slug() { gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null || basename "$MAIN_CHECKOUT"; }
# owner_session <pr> — a `Session: <name>` (or `Owner-session:`) line in the PR body, else `*`.
owner_session() {
  local s
  s="$(gh pr view "$1" --json body --jq .body 2>/dev/null | grep -E '^[[:space:]]*(Owner-session|Session):' | head -1 | sed -E 's/^[^:]*:[[:space:]]*`?([A-Za-z0-9@._-]+).*/\1/' || true)"
  echo "${s:-*}"
}

# collect — the ready PRs into $PKT/selected.tsv (pr, head, sha, files|…) and
# every PR it passed over, with why, into $PKT/skipped.tsv.
collect() {
  local sel="$PKT/selected.tsv" skp="$PKT/skipped.tsv" num head sha draft labels why files risk
  : > "$sel"; : > "$skp"
  G fetch -q origin
  while IFS=$'\t' read -r num head sha draft labels; do
    [ -n "$num" ] || continue
    why=""; files=""
    if [ "$draft" = true ]; then why="a draft"
    elif case ",$labels," in *,hold,*) true ;; *) false ;; esac; then why="labelled hold"
    elif case ",$labels," in *,needs-human,*) true ;; *) false ;; esac || [ "$(st --arg p "$num" 'any(.needsHuman[]; . == $p)')" = true ]; then why="needs-human"
    elif [ "$(ctx_state local/pr-bar "$sha")" != success ]; then why="no local/pr-bar=success on its current head ${sha:0:9}"
    elif [ "$(st --arg p "$num" '.redHeads[$p] // ""')" = "$sha" ]; then why="red at this head tonight; waiting for a fix push"
    elif [ "$(st --arg p "$num" '.conflictHeads[$p] // ""')" = "$sha" ]; then why="did not merge onto main at this head; waiting for a rebase"
    elif ! G fetch -q origin "$head" 2>/dev/null || [ "$(G rev-parse -q --verify "origin/$head" || true)" != "$sha" ]; then why="its head moved, or is not on origin (a fork?)"
    else
      files="$(G diff --name-only "$(G merge-base origin/main "$sha")" "$sha")"
      risk="$(printf '%s\n' "$files" | review_risk_of_files | paste -sd';' -)"
      if [ -n "$risk" ] && [ "$(ctx_state local/review "$sha")" != success ]; then why="risky ($risk) and no local/review=success"; fi
    fi
    if [ -n "$why" ]; then printf '%s\t%s\n' "$num" "$why" >> "$skp"; continue; fi
    printf '%s\t%s\t%s\t%s\n' "$num" "$head" "$sha" "$(printf '%s\n' "$files" | paste -sd'|' -)" >> "$sel"
  done < <(gh pr list --state open --base main --limit "${OPENWOP_BATCH_AUTO_LIST_LIMIT:-200}" \
             --json number,headRefName,headRefOid,isDraft,labels \
             --jq '.[] | [.number, .headRefName, .headRefOid, (.isDraft | tostring), ([.labels[].name] | join(","))] | @tsv')
}

# make_plan — $PKT/plan.json from the selection, the planner and the state.
make_plan() {
  jq -R -s --argjson cap "$(st .cap)" \
    '{cap: $cap, prs: [split("\n")[] | select(length > 0) | split("\t") | {number: (.[0] | tonumber), files: (.[3] | split("|"))}]}' \
    "$PKT/selected.tsv" | node "$PLANNER" plan > "$PKT/plan.raw.json"
  jq -R -s --slurpfile p "$PKT/plan.raw.json" --slurpfile st "$AUTO_STATE" --rawfile sel "$PKT/selected.tsv" '
    {mode: "auto", night: $st[0].night, cap: $p[0].cap, subBatches: $p[0].subBatches, areas: $p[0].areas,
     ready: [$sel | split("\n")[] | select(length > 0) | split("\t") | {pr: (.[0] | tonumber), sha: .[2]}],
     skipped: [split("\n")[] | select(length > 0) | split("\t") | {pr: (.[0] | tonumber), reason: .[1]}],
     attempts: $st[0].attempts, needsHuman: $st[0].needsHuman,
     next: (if ($p[0].subBatches | length) > 0
            then "scripts/merge-train.sh " + ($p[0].subBatches[0] | map(tostring) | join(" "))
            else "nothing is ready; run auto again when a PR head gets local/pr-bar=success" end)}' \
    "$PKT/skipped.tsv" > "$PKT/plan.json"
}
print_plan() {
  jq -r '"auto plan (night \(.night), cap \(.cap)): \(.ready | length) ready, \(.skipped | length) passed over, \(.subBatches | length) sub-batch(es)",
    (.subBatches | to_entries[] | "  sub-batch \(.key + 1): #\(.value | map(tostring) | join(" #"))  →  scripts/merge-train.sh \(.value | map(tostring) | join(" "))"),
    (.skipped[] | "  passed over #\(.pr): \(.reason)")' "$PKT/plan.json"
}

# run_sub_batch <label> <pr>… — one merge train, its log kept in $PKT (LAST_LOG).
run_sub_batch() {
  local label="$1" rc=0; shift
  LAST_LOG="$PKT/auto-$(date -u +%Y%m%dT%H%M%SZ)-$label.log"
  say "auto: sub-batch $label: scripts/merge-train.sh $* (cap $(st .cap))"
  mark auto-gate start "$label prs=$*"
  # A machine re-run gates the SAME head that just went red, which merge-train.sh
  # otherwise skips (an already-red head waits for a fix). Only the re-run opts in.
  local retry="${OPENWOP_TRAIN_RETRY_RED:-0}"; case "$label" in rerun-*) retry=1 ;; esac
  OPENWOP_TRAIN_RETRY_RED="$retry" bash "$ROOT/scripts/merge-train.sh" "$@" 2>&1 | tee "$LAST_LOG" || rc=${PIPESTATUS[0]}
  mark auto-gate end "$label rc=$rc"
  return "$rc"
}

# machine_shaped <log> — a timeout or memory signature, and no file the gate's
# recheck (ci.sh tg_recheck_reds, every failing file since 2026-12-01) re-ran alone failed again.
machine_shaped() {
  grep -qE "$MACHINE_RE" "$1" || return 1
  ! grep -q 'FAILS alone at this tree' "$1"
}
failing_tests() { # failing_tests <log> — "file > test" names, at most 8, "; "-joined
  sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -oE 'FAIL +[^ ]+\.(test|spec)\.[a-z]+( > .*)?' | sed -E 's/^FAIL +//' \
    | sort -u | head -8 | paste -sd';' - | sed 's/;/; /g' || true
}

# write_auto_packet <pr> <sha> <log> <attempt> → its path. The same shape as a batch packet.
write_auto_packet() {
  local pr="$1" sha="$2" log="$3" n="$4" p
  p="$PKT/red-$1-${2:0:9}-a$4.md"
  {
    echo "# Red in the integrator \`$NAME\`: #$pr (${sha:0:9}), attempt $n of $FIX_MAX"
    echo
    echo "merge-train.sh bisected its sub-batch to this PR (ADR 1169 F2a/F3). Full log: \`$log\`."
    echo
    echo "## What it changed"
    echo '```'
    G diff --stat "$(G merge-base origin/main "$sha" 2>/dev/null || echo "$sha^")" "$sha" 2>/dev/null | tail -40
    echo '```'
    echo
    echo "## Failing lines of the red gate"
    echo '```'
    failure_lines "$log"
    echo '```'
    echo
    echo "## To fix"
    echo "1. Read the failures above, then the full log. A Tracegate MISS is a recorder bug, not this PR's (CLAUDE.md)."
    echo "2. Reproduce one failing test alone on the PR's branch. \"Passes alone\" does not make it a flake: read the Received diff."
    echo "3. Push the fix to the PR's branch and re-run the per-PR bar. The new local/pr-bar status puts it back in the queue."
    echo "4. Never weaken or delete a test to make it pass."
  } > "$p"
  echo "$p"
}

# fix_request <pr> <sha> <log> — count the attempt; send the note, or give up to a person.
fix_request() {
  local pr="$1" sha="$2" log="$3" n to packet tests text
  n=$(( $(st --arg p "$pr" '.attempts[$p] // 0') + 1 ))
  st_set '.attempts[$p] = $n | .redHeads[$p] = $s' --arg p "$pr" --argjson n "$n" --arg s "$sha"
  if [ "$n" -gt "$FIX_MAX" ]; then
    st_set '.needsHuman = ((.needsHuman + [$p]) | unique)' --arg p "$pr"
    gh pr edit "$pr" --add-label needs-human >/dev/null 2>&1 || true
    gh pr comment "$pr" --body "$(printf 'Red again in the integrator (ADR 1169 F3) at `%s`, after %s fix attempt(s) tonight. Labelled `needs-human` and left out of the rest of tonight'"'"'s sub-batches. Last log: `%s`.\n' "${sha:0:9}" "$FIX_MAX" "$log")" >/dev/null 2>&1 || true
    say "auto: #$pr is red for the $n-th time tonight: labelled needs-human, out of tonight's sub-batches"
    return 0
  fi
  packet="$(write_auto_packet "$pr" "$sha" "$log" "$n")"
  tests="$(failing_tests "$log")"
  to="$(owner_session "$pr")"
  text="$REPO_SLUG#$pr is red in the integrator (ADR 1169 F3). head $sha; attempt $n of $FIX_MAX tonight; failure packet $(basename "$packet" .md) at $packet; failing: ${tests:-see the packet}. Push a fix to the PR's branch and re-run the per-PR bar; the new local/pr-bar status puts it back in the queue. Never weaken or delete a test to pass."
  bus_note "$to" "fix-request $REPO_SLUG#$pr" "${text:0:1900}"
  gh pr comment "$pr" --body "$(printf 'Red in the integrator (ADR 1169 F3), attempt %s of %s tonight.\n\n<details><summary>Failure packet</summary>\n\n%s\n\n</details>\n' "$n" "$FIX_MAX" "$(cat "$packet")")" >/dev/null 2>&1 || true
  echo "fix request: #$pr attempt $n of $FIX_MAX → $to (packet $packet)"
}

# on_red <pr> <log> — 0 when it was the machine and its one re-run went green; 1 for a code red.
on_red() {
  local pr="$1" log="$2" sha key rc
  sha="$(gh pr view "$pr" --json headRefOid --jq .headRefOid)"
  key="$pr@$sha"
  if machine_shaped "$log" && [ "$(st --arg k "$key" '.reruns[$k] // 0')" = 0 ]; then
    st_set '.reruns[$k] = 1' --arg k "$key"
    say "auto: #$pr's red looks like the machine (a timeout or memory error, and nothing failed alone): one re-run, no fix request"
    rc=0; run_sub_batch "rerun-$pr" "$pr" || rc=$?
    [ "$rc" -ne 0 ] || return 0
    log="$LAST_LOG"
  fi
  fix_request "$pr" "$sha" "$log"
  return 1
}

# on_conflict <pr> — it does not merge onto main plus the PRs before it: ask for a rebase (not an attempt).
on_conflict() {
  local pr="$1" sha
  sha="$(gh pr view "$pr" --json headRefOid --jq .headRefOid)"
  st_set '.conflictHeads[$p] = $s' --arg p "$pr" --arg s "$sha"
  bus_note "$(owner_session "$pr")" "fix-request $REPO_SLUG#$pr" "$REPO_SLUG#$pr at head $sha does not merge onto origin/main plus the PRs before it in its sub-batch (ADR 1169 F2a). Rebase it onto origin/main and push; this is not counted as a fix attempt. Log: $LAST_LOG"
  echo "rebase request: #$pr (does not merge at ${sha:0:9})"
}

cmd_auto() {
  factory_check "batch.sh auto"
  claim
  state_init
  REPO_SLUG="$(repo_slug)"
  local round=0 sb rc c culprits code_red
  while :; do
    collect; make_plan
    if [ "$DRY" -eq 1 ]; then
      if [ "$JSON" -eq 1 ]; then cat "$PKT/plan.json"; else print_plan; echo "dry run: nothing was gated or merged."; fi
      return 0
    fi
    sb="$(jq -r '.subBatches[0] // [] | map(tostring) | join(" ")' "$PKT/plan.json")"
    if [ -z "$sb" ]; then
      print_plan
      echo "auto: nothing (more) is ready after $round sub-batch(es); cap is $(st .cap)."
      echo "next: run scripts/batch.sh auto $NAME again when a PR gets local/pr-bar=success on its head"
      return 0
    fi
    round=$((round + 1))
    if [ "$round" -gt "$AUTO_ROUNDS" ]; then
      echo "auto: stopping after $AUTO_ROUNDS sub-batches (OPENWOP_BATCH_AUTO_ROUNDS); still queued: $(jq -r '[.subBatches[][]] | length' "$PKT/plan.json") PR(s)."
      echo "next: scripts/batch.sh auto $NAME"
      return 0
    fi
    factory_check "batch.sh auto (sub-batch $round)"
    print_plan
    # shellcheck disable=SC2086 # $sb is a list of PR numbers
    rc=0; run_sub_batch "$round" $sb || rc=$?
    if [ "$rc" -eq 0 ]; then cap_after green; record "$round" "$sb" green; continue; fi
    c="$(sed -n 's/^merge-train: #\([0-9]*\) did not merge onto main.*/\1/p' "$LAST_LOG" | head -1)"
    if [ -n "$c" ]; then on_conflict "$c"; record "$round" "$sb" "conflict #$c"; continue; fi
    culprits="$(sed -n 's/^merge-train: RED, left open: //p' "$LAST_LOG" | tail -1 | tr -d '#')"
    [ -n "$culprits" ] || die "the train for #$sb stopped for a reason that is not a red (exit $rc). Nothing was counted against any PR." "read $LAST_LOG; if main moved or a train lock was held, run scripts/batch.sh auto $NAME again"
    code_red=0
    for c in $culprits; do on_red "$c" "$LAST_LOG" || code_red=1; done
    if [ "$code_red" -eq 1 ]; then cap_after red; record "$round" "$sb" "red #${culprits// / #}"
    else record "$round" "$sb" "machine #${culprits// / #}, re-run green"; fi
  done
}

case "$CMD" in
  open) cmd_open ;;
  merge) cmd_merge ;;
  sync) cmd_sync ;;
  status) cmd_status ;;
  close) cmd_close ;;
  bisect) cmd_bisect ;;
  auto) cmd_auto ;;
  *) usage ;;
esac
