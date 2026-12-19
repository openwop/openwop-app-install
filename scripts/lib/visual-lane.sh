# shellcheck shell=bash
# The non-blocking visual lane's shared steps, used by scripts/visual-rebaseline.sh and
# scripts/visual-nightly.sh. Bash 3.2 (macOS /bin/bash): no mapfile, no associative arrays.
#
# What a repo must have for this lane (every repo in ~/.config/openwop/night-repos does,
# measured 2026-12-01):
#   - a git checkout whose `origin` is its GitHub repo (`gh` must be signed in for it);
#   - scripts/e2e-pinned-baselines.sh, the repo's own recorder: it renders the @visual specs
#     in the version-pinned Playwright image (frontend/react/e2e/pinned-browser.json) and
#     writes the `-pinned` baselines plus e2e/pinned-baselines.lock.json. Needs Docker;
#   - backend/typescript and frontend/react npm workspaces (the recorder boots the e2e backend).
# The recorder is the one in the checked-out commit, so a PR is re-recorded with the
# renderer pin that PR carries.

# visual_repo_dir <name-or-dir>: a night-repos name (name=/abs/path lines), else a directory.
visual_repo_dir() {
  local arg="$1" cfg="${OPENWOP_NIGHT_CONFIG:-$HOME/.config/openwop/night-repos}" line
  if [ -d "$arg" ]; then (cd "$arg" && pwd); return 0; fi
  if [ -f "$cfg" ]; then
    while IFS= read -r line; do
      case "$line" in "#"*|"") continue ;; esac
      if [ "${line%%=*}" = "$arg" ]; then printf '%s\n' "${line#*=}"; return 0; fi
    done < "$cfg"
  fi
  echo "visual-lane: '$arg' is neither a directory nor a repo named in $cfg" >&2
  return 1
}

# visual_heavy <step> -- <cmd…>: run through the machine-wide heavy slot when the repo has one.
visual_heavy() {
  local step="$1"; shift; [ "${1:-}" = -- ] && shift
  local heavy="${OPENWOP_HEAVY:-$VISUAL_REPO/scripts/heavy.sh}"
  if [ -f "$heavy" ]; then bash "$heavy" "${OPENWOP_HEAVY_SESSION:-visual-lane}:$step" -- "$@"
  else "$@"; fi
}

# visual_scratch <commit>: a detached scratch worktree of VISUAL_REPO at <commit> -> $VISUAL_WT.
visual_scratch() {
  VISUAL_WT="$(mktemp -d "${TMPDIR:-/tmp}/visual-lane.XXXXXX")"
  rmdir "$VISUAL_WT"
  git -C "$VISUAL_REPO" worktree add --quiet --detach "$VISUAL_WT" "$1" || return 1
}
visual_scratch_remove() {
  [ -n "${VISUAL_WT:-}" ] && [ -d "$VISUAL_WT" ] || return 0
  git -C "$VISUAL_REPO" worktree remove --force "$VISUAL_WT" 2>/dev/null || rm -rf "$VISUAL_WT"
  git -C "$VISUAL_REPO" worktree prune 2>/dev/null || true
}

# visual_record <review-dir>: provision the scratch worktree and run the pinned recorder.
# OPENWOP_VISUAL_RECORD_CMD replaces the recorder (a test's fake); OPENWOP_VISUAL_SKIP_PROVISION=1
# skips npm ci and the backend build (the fake needs neither).
visual_record() {
  local review="$1"
  if [ "${OPENWOP_VISUAL_SKIP_PROVISION:-0}" != 1 ]; then
    [ -f "$VISUAL_WT/scripts/e2e-pinned-baselines.sh" ] || { echo "visual-lane: $VISUAL_WT has no scripts/e2e-pinned-baselines.sh (the pinned recorder this lane runs)" >&2; return 2; }
    # The DAEMON, not just the CLI, and BEFORE provisioning. MEASURED 2026-12-01: with the CLI
    # present and the daemon down, a run queued ~3.5 h, provisioned, then failed at `docker run` (125).
    docker info >/dev/null 2>&1 || { echo "visual-lane: the Docker daemon is not reachable (docker info failed); the pinned recorder needs it" >&2; return 2; }
  fi
  # ONE heavy-slot hold for provisioning AND recording. Four holds (npm ci x2, build, record)
  # re-queued four times: MEASURED 2026-12-01, ~3 h 30 min of queueing for one run.
  visual_heavy visual-record -- bash -c '. "$1"; VISUAL_WT="$2"; visual_record_in_slot "$3"' _ \
    "${BASH_SOURCE[0]}" "$VISUAL_WT" "$review"
}
# The work inside the slot (or run directly when the repo has no slot).
visual_record_in_slot() {
  local review="$1"
  if [ "${OPENWOP_VISUAL_SKIP_PROVISION:-0}" != 1 ]; then
    (cd "$VISUAL_WT/backend/typescript" && npx -y npm@10.9.8 ci --no-audit --no-fund >/dev/null && npm run build >/dev/null) || return 1
    (cd "$VISUAL_WT/frontend/react" && npm ci --no-audit --no-fund >/dev/null) || return 1
  fi
  if [ -n "${OPENWOP_VISUAL_RECORD_CMD:-}" ]; then
    (cd "$VISUAL_WT" && bash -c "$OPENWOP_VISUAL_RECORD_CMD" _ "$review")
  else
    bash "$VISUAL_WT/scripts/e2e-pinned-baselines.sh" "$review"
  fi
}

# visual_changed: every changed or new screenshot (and the pair lock) in the scratch worktree,
# one repo-relative path per line.
visual_changed() {
  git -C "$VISUAL_WT" status --porcelain --untracked-files=all -- frontend/react/e2e \
    | sed 's/^...//' | grep -E '\.png$|/pinned-baselines\.lock\.json$' || true
}
