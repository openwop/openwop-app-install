#!/usr/bin/env bash
# Nightly visual drift: does main's committed screenshot set still match a fresh render?
#
#   scripts/visual-nightly.sh [--repo <night-repos name | dir>]… [--all] [--ref <ref>]
#
# For each repo (default: the one this script lives in; --all = every repo in
# ~/.config/openwop/night-repos): a detached scratch worktree at origin/main (or --ref),
# the repo's pinned recorder with --update-snapshots (scripts/e2e-pinned-baselines.sh, the
# @visual specs in the version-pinned Playwright image), then `git status` on the baselines.
# Any image the render rewrote is DRIFT: main's committed image no longer matches what main
# renders. Drift, and a run that could not complete, go to the release bus as ONE note per
# repo (`re: visual:<repo>`). A clean run posts nothing. Nothing is committed or pushed, and
# nothing blocks: the screenshots are out of the merge gate, and this is how drift is seen.
#
# The note carries repo names, a commit and image file names only. Never put a secret in it
# (release-bus.mjs also refuses a note whose text looks like a credential).
#
# Env: OPENWOP_VISUAL_BUS_ACCOUNT (default admin@myndhyve.ai), OPENWOP_RELEASE_BUS_BUCKET
# (default openwop-dev-release-queue), OPENWOP_VISUAL_BUS_SCRIPT (default this repo's
# scripts/lib/release-bus.mjs), OPENWOP_HEAVY_SESSION (heavy-slot owner prefix).
# Repo assumptions: scripts/lib/visual-lane.sh. Behaviour test: scripts/test-visual-lane.sh.
# Exit: 0 every repo ran (drift or not), 1 a repo could not be checked, 2 usage.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/visual-lane.sh
. "$HERE/lib/visual-lane.sh"
trap visual_scratch_remove EXIT

REPOS=(); REF=""; ALL=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) REPOS+=("${2:?--repo needs a name or dir}"); shift 2 ;;
    --all) ALL=1; shift ;;
    --ref) REF="${2:?--ref needs a ref}"; shift 2 ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "visual-nightly: unknown argument $1" >&2; exit 2 ;;
  esac
done
if [ "$ALL" = 1 ]; then
  cfg="${OPENWOP_NIGHT_CONFIG:-$HOME/.config/openwop/night-repos}"
  [ -f "$cfg" ] || { echo "visual-nightly: --all needs $cfg" >&2; exit 2; }
  while IFS= read -r line; do case "$line" in "#"*|"") ;; *) REPOS+=("${line%%=*}") ;; esac; done < "$cfg"
fi
[ "${#REPOS[@]}" -gt 0 ] || REPOS=("$(cd "$HERE/.." && pwd)")

BUS="${OPENWOP_VISUAL_BUS_SCRIPT:-$HERE/lib/release-bus.mjs}"
HOST="$(hostname -s 2>/dev/null || hostname)"
note() { # note <repo> <text>
  local json
  json="$(node -e 'process.stdout.write(JSON.stringify({kind:"note",from:process.argv[1],to:"*",re:process.argv[2],text:process.argv[3]}))' \
    "visual-nightly@$HOST" "visual:$1" "$2")"
  CLOUDSDK_CORE_ACCOUNT="${OPENWOP_VISUAL_BUS_ACCOUNT:-admin@myndhyve.ai}" \
  OPENWOP_RELEASE_BUS_BUCKET="${OPENWOP_RELEASE_BUS_BUCKET:-openwop-dev-release-queue}" \
    node "$BUS" publish "$json"
}

overall=0
for r in "${REPOS[@]}"; do
  VISUAL_REPO="$(visual_repo_dir "$r")" || { overall=1; continue; }
  name="$(basename "$VISUAL_REPO")"
  [ -d "$r" ] || name="$r"
  echo "▶ visual-nightly: $name ($VISUAL_REPO)"
  ref="${REF:-origin/main}"
  if [ -z "$REF" ]; then git -C "$VISUAL_REPO" fetch --quiet origin main || { note "$name" "visual-nightly could not fetch origin/main for $name; no drift check ran tonight."; overall=1; continue; }; fi
  sha="$(git -C "$VISUAL_REPO" rev-parse --verify "$ref^{commit}" 2>/dev/null)" || { echo "  no such ref $ref" >&2; overall=1; continue; }
  if ! visual_scratch "$sha"; then note "$name" "visual-nightly could not check out ${sha:0:9} for $name; no drift check ran tonight."; overall=1; continue; fi
  review="$(mktemp -d "${TMPDIR:-/tmp}/visual-nightly.XXXXXX")"
  rc=0; visual_record "$review" > "$review/record.log" 2>&1 || rc=$?
  imgs=(); while IFS= read -r f; do case "$f" in *.png) imgs+=("$f") ;; esac; done < <(visual_changed)
  visual_scratch_remove
  if [ "$rc" = 2 ]; then
    note "$name" "visual-nightly could not run the pinned recorder for $name at ${sha:0:9} (missing Docker or scripts/e2e-pinned-baselines.sh); no drift check ran tonight."
    overall=1; continue
  fi
  if [ "${#imgs[@]}" -gt 0 ]; then
    list=""; n=0
    for f in "${imgs[@]}"; do n=$((n + 1)); [ "$n" -le 12 ] && list="$list${list:+, }${f##*/}"; done
    [ "$n" -gt 12 ] && list="$list (+$((n - 12)) more)"
    text="$name main ${sha:0:9}: ${#imgs[@]} committed screenshot(s) no longer match a fresh pinned render: $list."
    [ "$rc" = 0 ] || text="$text The recorder also exited $rc, so the list may be partial."
    text="$text Re-record on a PR with scripts/visual-rebaseline.sh <pr>, after checking the change is intended."
    echo "  DRIFT: ${#imgs[@]} image(s)"; printf '    %s\n' "${imgs[@]}"
    note "$name" "$text"
  elif [ "$rc" != 0 ]; then
    echo "  the recorder exited $rc with no image changed (log: $review/record.log)"
    note "$name" "visual-nightly: the pinned recorder exited $rc for $name at ${sha:0:9} without rewriting an image; the visual specs did not all run. Log on $HOST: $review/record.log"
    overall=1
  else
    echo "  no drift at ${sha:0:9}"
  fi
done
exit "$overall"
