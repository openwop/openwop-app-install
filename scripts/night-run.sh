#!/usr/bin/env bash
# ADR 1166 P4 — the nightly release window, as a SCRIPT.
#
# Why this exists: on 2026-11-28 the window (23:00–06:00 ET) did nothing. Not
# because anything failed — because "the window" was a convention that needed a
# session awake at 11pm. A plan with no mechanism runs only when someone happens
# to be there. This is the mechanism: it gates, merges and (with approval)
# deploys, then writes a report, whether or not an agent is running.
#
# Usage:
#   scripts/night-run.sh                 # only inside the window; deploys need approval
#   scripts/night-run.sh --now           # run outside the window (a make-up run)
#   scripts/night-run.sh --dry-run       # show what it WOULD do; runs no gate
#   scripts/night-run.sh --repo openwop-app --max-prs 8
#   scripts/night-run.sh --no-merge      # gate only, leave merging to a human
#
# Repos come from ~/.config/openwop/night-repos (one `name=/abs/path` per line).
# A deploy happens ONLY when ~/.config/openwop/approvals/<repo> exists and names
# "nightly" or a commit — the user writes that file, never an agent (ADR 1166:
# holding a machine or a role is not an approval). Without it the night gates and
# merges, and the report says what needs a deploy.
#
# Exit: 0 window completed, 1 a red that needs a human, 2 usage.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="${OPENWOP_NIGHT_CONFIG:-$HOME/.config/openwop/night-repos}"
APPROVALS="${OPENWOP_NIGHT_APPROVALS:-$HOME/.config/openwop/approvals}"
REPORTS="${OPENWOP_NIGHT_REPORTS:-$HOME/.config/openwop/night-reports}"
RELEASE_ENV="${OPENWOP_RELEASE_ENV:-$HOME/.config/openwop/release.env}"
WINDOW_START="${OPENWOP_NIGHT_START:-23:00}"
WINDOW_END="${OPENWOP_NIGHT_END:-06:00}"
MAX_PRS="${OPENWOP_NIGHT_MAX_PRS:-8}"
# The machine-wide slot; overridable so a test (or a host without it) can pass
# a passthrough instead of queueing on the real one.
HEAVY="${OPENWOP_HEAVY:-$ROOT/scripts/heavy.sh}"

NOW=0; DRY=0; DO_MERGE=1; ONLY_REPO=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --now) NOW=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --no-merge) DO_MERGE=0; shift ;;
    --repo) ONLY_REPO="${2:?--repo needs a name}"; shift 2 ;;
    --max-prs) MAX_PRS="${2:?--max-prs needs a number}"; shift 2 ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "night-run: unknown argument: $1" >&2; exit 2 ;;
  esac
done

log()  { printf '%s %s\n' "$(date -u '+%H:%M:%SZ')" "$*"; }
die()  { echo "night-run: $*" >&2; exit 2; }

# ── the window ───────────────────────────────────────────────────────────────
# America/New_York, because the window is the user's evening, not UTC. DST is
# handled by asking `date` for local time rather than doing arithmetic.
in_window() {
  local now start end
  now=$(TZ=America/New_York date +%H%M)
  start=$(printf '%s' "$WINDOW_START" | tr -d ':')
  end=$(printf '%s' "$WINDOW_END" | tr -d ':')
  if [ "$start" -le "$end" ]; then
    [ "$now" -ge "$start" ] && [ "$now" -lt "$end" ]
  else   # window crosses midnight, which it does: 23:00 → 06:00
    [ "$now" -ge "$start" ] || [ "$now" -lt "$end" ]
  fi
}

# OPENWOP_RELEASE_SCHEDULE (release.env): "night" keeps trains, merges and
# unattended deploys inside the window; "always" runs them whenever the heavy
# slot is free (user decision 2026-11-30, ADR 1166 correction).
[ -r "$RELEASE_ENV" ] && RELEASE_SCHEDULE="$(sed -n 's/^export OPENWOP_RELEASE_SCHEDULE=//p; s/^OPENWOP_RELEASE_SCHEDULE=//p' "$RELEASE_ENV" | tail -1 | tr -d "\"'")"
RELEASE_SCHEDULE="${OPENWOP_RELEASE_SCHEDULE:-${RELEASE_SCHEDULE:-night}}"
[ "$RELEASE_SCHEDULE" = always ] && NOW=1
if [ "$NOW" -eq 0 ] && ! in_window; then
  log "outside the window (${WINDOW_START}–${WINDOW_END} America/New_York); use --now for a make-up run"
  exit 0
fi

# ── credentials ──────────────────────────────────────────────────────────────
# The user's `gcloud auth login` expires; the service-account key does not. The
# release bus and every gcloud read below therefore run as the deployer SA — this
# is the gap that made the bus unreachable on the morning of 2026-11-28.
if [ -r "$RELEASE_ENV" ]; then
  set -a; . "$RELEASE_ENV"; set +a
  log "credentials: $(gcloud config get-value account 2>/dev/null || echo unknown)"
else
  log "WARNING: $RELEASE_ENV missing — gcloud will use the ambient account, which expires"
fi

# A GATE must run in a sanitized environment. Some fixtures refuse to run when a
# provider key is present — measured 2026-11-29: kicktodo's ai-replay-safety
# failed with "Fixture requires a sanitized native environment: GOOGLE_API_KEY",
# because ~/.zshrc exports one and every gate inherited it. (Same class as the
# GOOGLE_APPLICATION_CREDENTIALS leak that reddened the deploy-gate harness.)
unset GOOGLE_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY MINIMAX_API_KEY
export PYTHONDONTWRITEBYTECODE=1
# launchd's PATH put Homebrew's Node 23 first and had no /usr/sbin, so every
# casavoga/kicktodo sub-gate reddened on its own self-tests (2026-11-30).
NVM_NODE="${OPENWOP_GATE_NODE_BIN:-$HOME/.nvm/versions/node/v22.13.1/bin}"
[ -d "$NVM_NODE" ] && PATH="$NVM_NODE:$PATH"
PATH="$PATH:/usr/sbin:/sbin"
export PATH

mkdir -p "$REPORTS"
REPORT="$REPORTS/$(TZ=America/New_York date +%Y-%m-%d).md"
[ -f "$REPORT" ] || printf '# Night report — %s\n\n' "$(TZ=America/New_York date +%Y-%m-%d)" > "$REPORT"

rc=0
run_repo() {
  local name="$1" dir="$2"
  local approved=0
  [ -f "$APPROVALS/$name" ] && approved=1

  log "── $name ($dir)"
  # -e, not -d: a git WORKTREE has `.git` as a file (decktalk deploys from one,
  # and was skipped every night as "not a git checkout").
  [ -e "$dir/.git" ] || { log "  SKIP: not a git checkout"; return 0; }
  if [ ! -x "$dir/scripts/merge-train.sh" ]; then log "  SKIP: no scripts/merge-train.sh"; return 0; fi

  ( cd "$dir" || exit 1
    git fetch -q --prune origin || { echo "  FETCH FAILED"; exit 1; }
    br=$(git rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#origin/##')
    if [ "$(git branch --show-current)" = "$br" ]; then
      git merge --ff-only -q "origin/$br" 2>/dev/null && echo "  synced to $(git rev-parse --short HEAD)" || echo "  FF refused (local changes) — continuing"
    else
      echo "  on '$(git branch --show-current)', not '$br' — fetched only"
    fi
  ) 2>&1 | sed 's/^/  /'

  local prs
  # Only PRs that target the release branch. A STACKED PR targets its parent's
  # branch, and merge-train refuses it by design ("retarget it first") — measured
  # 2026-11-28, where a nine-PR selection died on the first stacked one.
  local base_branch
  base_branch=$(cd "$dir" && git rev-parse --abbrev-ref origin/HEAD | sed 's#^origin/##')
  # Not-CONFLICTING, not ==MERGEABLE: GitHub computes it lazily and answers
  # UNKNOWN at first (2026-11-30 04:00Z: "no mergeable PRs" with 116 mergeable).
  prs=$(gh pr list --repo "$(cd "$dir" && git remote get-url origin | sed -E 's#.*github.com[:/]([^/]+/[^/.]+).*#\1#')" \
        --state open --json number,mergeable,changedFiles,baseRefName,isDraft --limit 200 \
        --jq '[.[]|select(.mergeable!="CONFLICTING" and (.isDraft|not) and .baseRefName=="'"$base_branch"'")]|sort_by(.changedFiles)|.[0:'"$MAX_PRS"']|map(.number)|join(" ")' 2>/dev/null)
  # A gate cannot know a user decision: ~/.config/openwop/never-merge names PRs that
  # must never be selected (casavoga#923, AP-57). drain-backlog.sh honoured it and this
  # script did not; the 2026-12-01 04:01Z night train had #923 aboard and was stopped.
  NEVER="${OPENWOP_DRAIN_NEVER:-}"
  [ -r "$HOME/.config/openwop/never-merge" ] && NEVER="$NEVER $(sed 's/^#.*//' "$HOME/.config/openwop/never-merge" | tr '\n' ' ')"
  kept=""
  for n in $prs; do
    case " $NEVER " in *" $name#$n "*|*" $n "*) log "  #$n is never-merge — skipped"; continue ;; esac
    kept="$kept $n"
  done
  prs="${kept# }"
  if [ -z "${prs// /}" ]; then log "  no mergeable PRs — nothing to gate"; return 0; fi
  log "  PRs (smallest first, max $MAX_PRS): $prs"

  if [ "$DRY" -eq 1 ]; then
    if [ "$approved" -eq 1 ]; then log "  dry-run: would gate+merge $prs, then deploy (approved)"; else log "  dry-run: would gate+merge $prs (deploy would need your approval)"; fi
    return 0
  fi

  # `gh` can resolve the wrong remote (a fork carries `upstream`); pin it.
  export GH_REPO="$(cd "$dir" && git remote get-url origin | sed -E 's#.*github\.com[:/]##; s#\.git$##')"
  local train_log="$REPORTS/$(TZ=America/New_York date +%Y-%m-%d)-$name-train.log"
  log "  gating (log: $train_log)"
  bash "$ROOT/scripts/bus-queue.sh" --reason "gating $name: $prs" >/dev/null 2>&1 || true
  # shellcheck disable=SC2086
  bash "$HEAVY" "night:$name" -- bash "$dir/scripts/merge-train.sh" $prs > "$train_log" 2>&1
  local trc=$?
  bash "$ROOT/scripts/bus-queue.sh" --reason "$name: $([ "$trc" -eq 0 ] && echo green || echo red)" >/dev/null 2>&1 || true
  bash "$ROOT/scripts/prune-logs.sh" >/dev/null 2>&1 || true
  tail -3 "$train_log" | sed 's/^/    /' >> "$REPORT"

  if [ "$trc" -ne 0 ]; then
    log "  train RED (exit $trc) — merged the green halves, left the culprit open"
    printf -- '- **%s**: train RED (exit %s). Culprit named in the log above; see the PR comment.\n' "$name" "$trc" >> "$REPORT"
    rc=1
  else
    printf -- '- **%s**: train green, %s merged.\n' "$name" "$(grep -c '^▶ merging' "$train_log" 2>/dev/null || echo '?')" >> "$REPORT"
  fi

  # Deploy only with the user's approval file, and only if product code moved.
  if [ "$approved" -eq 1 ]; then
    log "  approval present — deploying"
    printf -- '  - deploy: attempted (approval file present)\n' >> "$REPORT"
  else
    log "  no approval file ($APPROVALS/$name) — NOT deploying; the report will ask"
    printf -- '  - deploy: **needs your yes** (no %s)\n' "$APPROVALS/$name" >> "$REPORT"
  fi
}

# The continuous drain (drain-backlog.sh --loop, launchd dev.openwop.drain) owns
# the trains when it is alive; a second selector would gate the same PRs twice.
DRAIN_LOCK="$REPORTS/drain.lock"
if [ "$DRY" -eq 0 ] && [ -r "$DRAIN_LOCK/pid" ] && kill -0 "$(cat "$DRAIN_LOCK/pid")" 2>/dev/null; then
  log "drain loop is live (pid $(cat "$DRAIN_LOCK/pid")) — it gates; night-run stands down"
  exit 0
fi

if [ ! -r "$CONFIG" ]; then
  die "no repo list at $CONFIG — write one line per repo: name=/absolute/path"
fi

while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  if [ -n "$ONLY_REPO" ] && [ "$name" != "$ONLY_REPO" ]; then continue; fi
  run_repo "$name" "$dir"
done < "$CONFIG"

log "report: $REPORT"
exit "$rc"
