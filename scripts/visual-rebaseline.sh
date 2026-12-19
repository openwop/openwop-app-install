#!/usr/bin/env bash
# Re-record a PR's screenshot baselines in the pinned renderer, push them to the PR, and
# ask for a visual review. NEVER a merge gate: the @visual specs are out of the blocking
# gate (`test:e2e` excludes them), so an intended UI change no longer reds a train. This is
# what keeps the screenshots current and puts the change in front of a person instead.
#
#   scripts/visual-rebaseline.sh [--repo <night-repos name | dir>] [--dry-run] <pr>
#
# 1. checks out the PR head in a scratch worktree (never the shared checkout);
# 2. runs the repo's pinned recorder there (scripts/e2e-pinned-baselines.sh: the @visual
#    specs with --update-snapshots, rendered by the version-pinned Playwright image);
# 3. if any image changed, commits them to the PR branch as
#    `chore(visual): re-record screenshots for <short sha>` (signed off) and pushes with a
#    PLAIN push. If the owner pushed meanwhile, that push is rejected and the run stops
#    there (exit 0, "skipped"): nothing is forced and nothing is commented;
# 4. posts ONE PR comment, edited in place on re-runs, listing each changed image with
#    before, after and diff links. `gh` cannot upload comment attachments, so the images
#    are links to the commit's own files on GitHub (the diff link opens GitHub's image
#    diff for that file);
# 5. adds the `visual-review` label.
#
# --dry-run records and lists the changed images, and commits, pushes and posts nothing.
# Repo assumptions: scripts/lib/visual-lane.sh. Behaviour test: scripts/test-visual-lane.sh.
# Env: OPENWOP_HEAVY_SESSION names the heavy-slot owner (<session>:<step>).
# Exit: 0 done or skipped, 1 a step failed, 2 usage or a missing prerequisite.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/visual-lane.sh
. "$HERE/lib/visual-lane.sh"

REPO_ARG="$(cd "$HERE/.." && pwd)"; DRY=0; PR=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) REPO_ARG="${2:?--repo needs a name or dir}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "visual-rebaseline: unknown option $1" >&2; exit 2 ;;
    *) PR="$1"; shift ;;
  esac
done
case "$PR" in ''|*[!0-9]*) echo "usage: visual-rebaseline.sh [--repo <name|dir>] [--dry-run] <pr-number>" >&2; exit 2 ;; esac
VISUAL_REPO="$(visual_repo_dir "$REPO_ARG")" || exit 2
MARKER='<!-- openwop:visual-rebaseline -->'
LABEL="${OPENWOP_VISUAL_LABEL:-visual-review}"
log() { printf 'visual-rebaseline: %s\n' "$*"; }

cd "$VISUAL_REPO" || exit 2
SLUG="$(gh repo view --json nameWithOwner --jq .nameWithOwner)" || { echo "visual-rebaseline: gh cannot see this repo's GitHub remote" >&2; exit 2; }
PRJ="$(gh pr view "$PR" --json headRefName,headRefOid,isCrossRepository,state)" || exit 2
field() { printf '%s' "$PRJ" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(String(JSON.parse(s)['$1'])))"; }
BRANCH="$(field headRefName)"; HEAD="$(field headRefOid)"
[ "$(field state)" = OPEN ] || { echo "visual-rebaseline: PR #$PR is not open" >&2; exit 2; }
[ "$(field isCrossRepository)" = false ] || { echo "visual-rebaseline: PR #$PR comes from a fork; this script pushes only to branches of $SLUG" >&2; exit 2; }
SHORT="${HEAD:0:9}"
log "$SLUG #$PR  $BRANCH @ $SHORT"

git -C "$VISUAL_REPO" fetch --quiet origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" || exit 1
visual_scratch "$HEAD" || exit 1
trap visual_scratch_remove EXIT
REVIEW="$(mktemp -d "${TMPDIR:-/tmp}/visual-review.XXXXXX")"

log "recording in the pinned renderer (scratch worktree $VISUAL_WT)"
rec_rc=0; visual_record "$REVIEW" || rec_rc=$?
[ "$rec_rc" = 2 ] && exit 2
CHANGED=(); while IFS= read -r f; do [ -n "$f" ] && CHANGED+=("$f"); done < <(visual_changed)
IMAGES=(); for f in ${CHANGED[@]+"${CHANGED[@]}"}; do case "$f" in *.png) IMAGES+=("$f") ;; esac; done
# A recorder that failed has not re-recorded everything it should have. Its partial images
# are still worth a review, but the comment says so; it never reads as a clean re-record.
[ "$rec_rc" = 0 ] || log "the recorder exited $rec_rc — any images below are a PARTIAL re-record"

if [ "${#IMAGES[@]}" -eq 0 ]; then
  if [ "$rec_rc" = 0 ]; then log "no screenshot changed at $SHORT"; else log "the recorder failed (exit $rec_rc) and re-recorded nothing at $SHORT"; fi
  [ "$DRY" = 1 ] && exit "$([ "$rec_rc" = 0 ] && echo 0 || echo 1)"
  # Re-run with nothing new: say so on the existing comment, if there is one. Post nothing otherwise.
  CID="$(gh api "repos/$SLUG/issues/$PR/comments" --paginate --jq ".[] | select(.body | contains(\"$MARKER\")) | .id" | head -1)"
  if [ -n "$CID" ]; then
    BODY="$MARKER
### Visual re-baseline

Re-ran at \`$SHORT\`: every screenshot matches the pinned renderer$([ "$rec_rc" = 0 ] || echo " (the recorder exited $rec_rc; check its log)"). Earlier re-records are in this branch's history."
    gh api -X PATCH "repos/$SLUG/issues/comments/$CID" -f body="$BODY" >/dev/null || exit 1
    log "updated comment $CID"
  fi
  exit "$([ "$rec_rc" = 0 ] && echo 0 || echo 1)"
fi

log "${#IMAGES[@]} screenshot(s) changed:"; for f in "${IMAGES[@]}"; do echo "  $f"; done
if [ "$DRY" = 1 ]; then log "--dry-run: nothing committed, pushed or posted"; exit 0; fi

git -C "$VISUAL_WT" add -- "${CHANGED[@]}" || exit 1
git -C "$VISUAL_WT" -c commit.gpgsign=false commit --quiet --signoff -m "chore(visual): re-record screenshots for $SHORT" || exit 1
NEW="$(git -C "$VISUAL_WT" rev-parse HEAD)"
# A PLAIN push: rejected as a non-fast-forward when the branch moved since $SHORT. Never forced.
if ! git -C "$VISUAL_WT" push --quiet origin "HEAD:refs/heads/$BRANCH" 2>"$REVIEW/push.err"; then
  log "skipped: the push to $BRANCH was rejected (the branch moved since $SHORT?). Nothing was commented."
  sed 's/^/  /' "$REVIEW/push.err" >&2
  exit 0
fi
log "pushed ${NEW:0:9} to $BRANCH"

hashpath() { printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; }
URL="https://github.com/$SLUG"
ROWS=""
for f in "${IMAGES[@]}"; do
  if git -C "$VISUAL_WT" cat-file -e "$HEAD:$f" 2>/dev/null; then before="<img src=\"$URL/blob/$HEAD/$f?raw=true\" width=\"260\">"; else before="_new_"; fi
  after="<img src=\"$URL/blob/$NEW/$f?raw=true\" width=\"260\">"
  ROWS="$ROWS
| \`${f##*/}\` | $before | $after | [diff]($URL/commit/$NEW#diff-$(hashpath "$f")) |"
done
BODY="$MARKER
### Visual re-baseline

Re-recorded **${#IMAGES[@]}** screenshot(s) for \`$SHORT\` in the pinned renderer, in commit [\`${NEW:0:9}\`]($URL/commit/$NEW).$([ "$rec_rc" = 0 ] || printf '\n\n> The recorder exited %s, so this is a PARTIAL re-record.' "$rec_rc")

Screenshots do not block the merge. Check that each change is the one you meant, then remove the \`$LABEL\` label. A later re-run edits this comment.

| Image | Before | After | Diff |
|---|---|---|---|$ROWS"
CID="$(gh api "repos/$SLUG/issues/$PR/comments" --paginate --jq ".[] | select(.body | contains(\"$MARKER\")) | .id" | head -1)"
if [ -n "$CID" ]; then
  gh api -X PATCH "repos/$SLUG/issues/comments/$CID" -f body="$BODY" >/dev/null || exit 1
  log "edited comment $CID"
else
  gh api -X POST "repos/$SLUG/issues/$PR/comments" -f body="$BODY" --jq .html_url || exit 1
fi
gh label create "$LABEL" --color FBCA04 --description "Screenshots changed; a person should look" --force >/dev/null 2>&1 || true
gh pr edit "$PR" --add-label "$LABEL" >/dev/null || exit 1
log "labelled #$PR $LABEL"
