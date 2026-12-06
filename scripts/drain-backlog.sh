#!/usr/bin/env bash
# Drain the merge backlog, repo by repo, without idling the machine.
#
# One gate at a time is a hard constraint (CPU/swap), so the only way to get through
# ~70 PRs is to never leave the slot empty between trains. This loops: select up to
# MAX_PR_BATCH mergeable PRs that target the repo's release branch, train them, and
# continue. A red train has already bisected and merged its green halves; the
# culprit is recorded at its head sha in drain-red.tsv and skipped until its owner
# pushes, and the repo keeps draining. A red that leaves the WHOLE batch open is
# the machine or main, not a PR (2026-11-30: casavoga and kicktodo reddened every
# sub-gate on Node 23 + no /usr/sbin), so that stops the repo instead of
# bisecting the next batch into the same wall.
#
# Before a repo's train, bare origin/<base> must be green on the repo's quick
# checks (scripts/drain-main-health.sh, once per main tip). A red main launches
# no train and parks no PR (2026-12-01: 40 trains on a red main). The check is
# skipped when main's exact TREE already passed a full gate within the TTL — the
# tree a green train says it landed (ADR 1230 D1).
#
# Before anything is queued, the MACHINE must pass scripts/preflight-machine.sh
# (Xcode licence, gcloud token, node major, memory, Docker when a repo's pinned e2e
# lane needs it). An unfit machine queues nothing, posts ONE bus note, and the loop
# re-asks every OPENWOP_DRAIN_PREFLIGHT_POLL_S; a single pass exits 4 (ADR 1230 D2).
#
# --loop MIN repeats the pass every MIN minutes, forever (single instance), so the
# slot never idles after the night window (2026-11-30: night-run made one pass,
# exited at 09:19Z, and 122 PRs sat with the slot free).
#
# Docs-only PRs (ADR 1228) never ride a train: a repo that ships
# scripts/docs-lane.sh merges each on its own small exact gate first.
#
# Usage: scripts/drain-backlog.sh [--repo name] [--dry-run] [--max-trains N] [--loop MIN]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="${OPENWOP_NIGHT_CONFIG:-$HOME/.config/openwop/night-repos}"
BATCH="${OPENWOP_DRAIN_BATCH:-8}"
MAX_TRAINS="${OPENWOP_DRAIN_MAX_TRAINS:-12}"
LOG_DIR="${OPENWOP_DRAIN_LOGS:-$HOME/.config/openwop/night-reports}"
ONLY=""; DRY=0; LOOP_MIN=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) ONLY="${2:?}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --max-trains) MAX_TRAINS="${2:?}"; shift 2 ;;
    --loop) LOOP_MIN="${2:?}"; shift 2 ;;
    *) echo "drain: unknown arg $1" >&2; exit 2 ;;
  esac
done
# A GATE must run in a sanitized environment. Some fixtures refuse to run when a
# provider key is present — measured 2026-11-29: kicktodo's ai-replay-safety
# failed with "Fixture requires a sanitized native environment: GOOGLE_API_KEY",
# because ~/.zshrc exports one and every gate inherited it. (Same class as the
# GOOGLE_APPLICATION_CREDENTIALS leak that reddened the deploy-gate harness.)
unset GOOGLE_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY MINIMAX_API_KEY
export PYTHONDONTWRITEBYTECODE=1
# launchd's PATH put Homebrew's Node 23 first (gzip bytes differ, so the gate's
# golden-sha self-test reds) and had no /usr/sbin (lsof, sysctl: the port-owner
# and memory self-tests read "free"/empty). Fix it here, not only in the plist.
NVM_NODE="${OPENWOP_GATE_NODE_BIN:-$HOME/.nvm/versions/node/v22.13.1/bin}"
[ -d "$NVM_NODE" ] && PATH="$NVM_NODE:$PATH"
PATH="$PATH:/usr/sbin:/sbin"
export PATH

RELEASE_ENV="${OPENWOP_RELEASE_ENV:-$HOME/.config/openwop/release.env}"
# The release identity (bus as the SA) and OPENWOP_RELEASE_SCHEDULE.
if [ -r "$RELEASE_ENV" ]; then set -a; . "$RELEASE_ENV"; set +a; fi
# "always": drain whenever the slot is free. "night": only 23:00–06:00 ET.
in_schedule() {
  [ "${OPENWOP_RELEASE_SCHEDULE:-night}" = always ] && return 0
  local h; h=$((10#$(TZ=America/New_York date +%H)))
  [ "$h" -ge 23 ] || [ "$h" -lt 6 ]
}

mkdir -p "$LOG_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$LOG_DIR/drain-$STAMP.log"
RED_LIST="$LOG_DIR/drain-red.tsv"
touch "$RED_LIST"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$LOG"; }
HEAVY="${OPENWOP_HEAVY:-$ROOT/scripts/heavy.sh}"

# ── main must be green before any train ─────────────────────────────────────
# MEASURED 2026-12-01: main itself was red (new tar advisories reddened check-audit
# in the static checks) and this loop kept launching trains: 40 failed within
# minutes, and their PRs were bisected and parked in drain-red.tsv for a fault
# none of them caused. A train can only blame a PR. So before a repo's train, bare
# origin/<base> runs the repo's quick checks (scripts/drain-main-health.sh, through
# the heavy slot), once per main tip. A red main launches no train for that repo,
# parks no PR, and sends ONE bus note per red sha. The verdict is cached per sha in
# main-health/<repo>.tsv (sha, verdict, epoch, step, log) for a TTL, because a
# check like npm audit can turn red on an UNCHANGED sha when an advisory appears.
HEALTH_DIR="$LOG_DIR/main-health"
HEALTH_TTL_H="${OPENWOP_DRAIN_MAIN_HEALTH_TTL_H:-6}"
mkdir -p "$HEALTH_DIR"
MAIN_SHA=""; MAIN_STEP=""; MAIN_LOG=""
# health_cached <name> <sha> — prints "verdict<TAB>step<TAB>log" of a row younger
# than the TTL, or fails.
health_cached() {
  local f="$HEALTH_DIR/$1.tsv" now; now=$(date +%s)
  [ -r "$f" ] || return 1
  awk -F'\t' -v s="$2" -v min="$(( now - HEALTH_TTL_H * 3600 ))" \
    '$1==s && $3>=min {v=$2"\t"$4"\t"$5} END {if (v!="") {print v; exit 0} exit 1}' "$f"
}
# ── skip the check when main's exact TREE already passed a full gate (ADR 1230 D1) ──
# MEASURED 2026-12-03: main-health checks waited a median 55 min (max 2 h 08 m) for
# the slot, then ran 17 min, before EVERY repo's train. Yet a main a train just
# landed is, by merge-train.sh's own tree check ("main is <sha> and its tree is the
# tree that was gated"), a tree that has already passed the FULL gate, which runs
# every quick check and more. The record is that line, read from the TRAIN logs in
# $LOG_DIR (the drain's own `drain-<stamp>-<repo>-<n>.log` and a release manager's
# `rm-*.log`; never an appending log such as drain-<stamp>.log), never
# trusted by sha alone: the named commit's TREE must equal main's tree NOW, and the
# log must be younger than the same TTL as a cached verdict (an advisory can turn an
# unchanged tree red). Anything else — no line, an unknown sha, a different tree, an
# old log — runs the check. OPENWOP_DRAIN_SKIP_GATED=0 turns the skip off.
GATED_LINE_RE='merged [0-9]+ PR\(s\); main is [0-9a-f]+ and its tree is the tree that was gated'
# gated_tree_record <name> <dir> <sha> — prints the evidence (log path) when <sha>'s
# tree passed a gate within the TTL; fails otherwise.
gated_tree_record() {
  local name="$1" dir="$2" sha="$3" want f gsha
  [ "${OPENWOP_DRAIN_SKIP_GATED:-1}" = 0 ] && return 1
  want=$(git -C "$dir" rev-parse -q --verify "$sha^{tree}" 2>/dev/null) || return 1
  # Our own record first (a green train of this drain, written below), then the logs.
  if [ -r "$HEALTH_DIR/gated-trees.tsv" ]; then
    f=$(awk -F'\t' -v r="$name" -v t="$want" -v min="$(( $(date +%s) - HEALTH_TTL_H * 3600 ))" \
      '$1==r && $2==t && $3>=min {e=$5} END {if (e!="") print e}' "$HEALTH_DIR/gated-trees.tsv")
    [ -n "$f" ] && { echo "$f"; return 0; }
  fi
  [ "$HEALTH_TTL_H" -gt 0 ] 2>/dev/null || return 1
  # Only TRAIN logs, each written once by one train: `rm-*.log` (a release manager's
  # train) and `drain-<stamp>-<repo>-<n>.log` (this drain's). Never an appending log:
  # the drain's own drain-<stamp>.log and drain-launchd.log COPY the landing line
  # and stay fresh for as long as the loop runs, so their mtime would carry a
  # days-old gate past the TTL (review-lane BLOCK on #6608). -maxdepth 1:
  # main-health/ logs are quick checks, not gates. LC_ALL=C + -a: the logs carry
  # colour codes and can be large.
  while IFS= read -r f; do
    for gsha in $(LC_ALL=C grep -a -oE "$GATED_LINE_RE" "$f" 2>/dev/null | sed -E 's/.*main is ([0-9a-f]+) .*/\1/' | sort -u); do
      [ "$(git -C "$dir" rev-parse -q --verify "$gsha^{tree}" 2>/dev/null)" = "$want" ] && { echo "$f"; return 0; }
    done
  done < <(find "$LOG_DIR" -maxdepth 1 -type f \( -name 'rm-*.log' -o -name 'drain-*-*-[0-9]*.log' \) -mmin "-$(( HEALTH_TTL_H * 60 ))" \
             -exec env LC_ALL=C grep -a -lE "$GATED_LINE_RE" {} + 2>/dev/null)
  return 1
}
# record_gated_tree <name> <dir> <train log> — after a GREEN train: remember the tree
# it says it landed, verified against the commit it names.
record_gated_tree() {
  local name="$1" dir="$2" tl="$3" gsha tree
  gsha=$(LC_ALL=C grep -a -oE "$GATED_LINE_RE" "$tl" 2>/dev/null | tail -1 | sed -E 's/.*main is ([0-9a-f]+) .*/\1/')
  [ -n "$gsha" ] || return 0
  git -C "$dir" cat-file -e "$gsha^{commit}" 2>/dev/null || git -C "$dir" fetch -q origin 2>/dev/null
  tree=$(git -C "$dir" rev-parse -q --verify "$gsha^{tree}" 2>/dev/null) || return 0
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$tree" "$(date +%s)" "$gsha" "$tl" >> "$HEALTH_DIR/gated-trees.tsv"
}
# main_health <name> <dir> <base> — 0 green, 1 red, 2 could not check. Sets
# MAIN_SHA, MAIN_STEP and MAIN_LOG.
main_health() {
  local name="$1" dir="$2" base="$3" row verdict hl hrc ev
  MAIN_SHA=$(git -C "$dir" rev-parse "origin/$base" 2>/dev/null) || { MAIN_STEP="cannot resolve origin/$base"; return 2; }
  if row=$(health_cached "$name" "$MAIN_SHA"); then
    IFS=$'\t' read -r verdict MAIN_STEP MAIN_LOG <<< "$row"
    say "$name: main ${MAIN_SHA:0:9} is $verdict on the quick checks (cached)"
    [ "$verdict" = green ] && return 0
    main_red_note "$name"
    return 1
  fi
  if ev=$(gated_tree_record "$name" "$dir" "$MAIN_SHA"); then
    say "$name: main ${MAIN_SHA:0:9}'s tree already passed a full gate (${ev}); quick-check skipped"
    MAIN_STEP=""; MAIN_LOG="$ev"
    printf '%s\t%s\t%s\t%s\t%s\n' "$MAIN_SHA" green "$(date +%s)" "" "gated: $ev" >> "$HEALTH_DIR/$name.tsv"
    return 0
  fi
  hl="$HEALTH_DIR/$name-${MAIN_SHA:0:12}-$STAMP.log"
  say "$name: checking bare main ${MAIN_SHA:0:9} on the quick checks before any train"
  # Same env hygiene as a train: the check must not inherit the drain's own settings.
  env -u OPENWOP_RELEASE_SCHEDULE -u GOOGLE_API_KEY bash "$HEAVY" "drain:$name:main-health" -- \
    bash "$ROOT/scripts/drain-main-health.sh" "$dir" "$MAIN_SHA" "$hl" >>"$LOG" 2>&1
  hrc=$?
  MAIN_LOG="$hl"
  case "$hrc" in
    0) verdict=green; MAIN_STEP="" ;;
    1) verdict=red
       MAIN_STEP=$(sed -n 's/^failing step: //p' "$hl" 2>/dev/null | tail -1 | tr -d '\t')
       MAIN_STEP="${MAIN_STEP:-unknown step}" ;;
    # 3 is the check's own setup (worktree, install); 75 is heavy.sh giving up the
    # wait. Neither says anything about main, so neither is cached.
    *) MAIN_STEP="the check itself did not run to a verdict, exit $hrc, see $hl"; return 2 ;;
  esac
  printf '%s\t%s\t%s\t%s\t%s\n' "$MAIN_SHA" "$verdict" "$(date +%s)" "$MAIN_STEP" "$hl" >> "$HEALTH_DIR/$name.tsv"
  [ "$verdict" = green ] && return 0
  main_red_note "$name"
  return 1
}
# ONE bus note per red main sha: a cached or TTL re-check of the same sha does not
# re-send (the .noted file remembers which shas were announced).
main_red_note() {
  local name="$1" noted="$HEALTH_DIR/$1.noted" host json text
  grep -qx "$MAIN_SHA" "$noted" 2>/dev/null && return 0
  host=$(hostname -s 2>/dev/null || hostname)
  text="origin/main ${MAIN_SHA:0:12} of $name is RED on npm run ci:quick, failing step: $MAIN_STEP. The drain launches no $name train and parks no PR until main's tip changes and checks green. Log on $host: $MAIN_LOG"
  json=$(node -e 'console.log(JSON.stringify({kind:"note",from:process.argv[1],to:"*",re:process.argv[2],text:process.argv[3]}))' \
    "drain@$host" "main-red $name $MAIN_SHA" "$text") || return 0
  node "$ROOT/scripts/lib/release-bus.mjs" publish "$json" >>"$LOG" 2>&1 || true
  echo "$MAIN_SHA" >> "$noted"
}

# ── the MACHINE must be fit before anything is queued (ADR 1230 D2) ──────────
# MEASURED 2026-12-03: an unaccepted Xcode licence reddened every gate on Pro-48
# (33 self-tests), and an expired gcloud token silenced a machine's bus and broke
# its deploys; both were found hours into a slot wait. scripts/preflight-machine.sh
# answers in seconds. A failure launches no train, runs no main-health check, posts
# ONE bus note per distinct failure (preflight-machine.noted), and the loop waits
# OPENWOP_DRAIN_PREFLIGHT_POLL_S (default 120) before asking again. Once fit again,
# one "cleared" note. OPENWOP_PREFLIGHT_MACHINE=off skips it.
PREFLIGHT="${OPENWOP_PREFLIGHT_MACHINE_CMD:-bash $ROOT/scripts/preflight-machine.sh}"
# preflight_note <noted file> <signature> <re> <text> — one note per signature change.
preflight_note() {
  local host json
  [ "$DRY" -eq 1 ] && return 0
  [ "$(cat "$1" 2>/dev/null)" = "$2" ] && return 0
  host=$(hostname -s 2>/dev/null || hostname)
  json=$(node -e 'console.log(JSON.stringify({kind:"note",from:process.argv[1],to:"*",re:process.argv[2],text:process.argv[3]}))' \
    "drain@$host" "$3" "$4") || return 0
  node "$ROOT/scripts/lib/release-bus.mjs" publish "$json" >>"$LOG" 2>&1 || true
  printf '%s\n' "$2" > "$1"
}
# machine_fit <scope> <repo dir> [preflight args] — 0 fit; else logs the failure,
# notes it once per scope (the machine, or one repo's Docker need), returns 1.
machine_fit() {
  local scope="$1" repo="$2" out rc sig host noted re fails; shift 2
  noted="$LOG_DIR/preflight-machine${scope:+.$scope}.noted"
  host=$(hostname -s 2>/dev/null || hostname)
  re="machine-preflight $host${scope:+ $scope}"
  # shellcheck disable=SC2086
  out=$($PREFLIGHT --for drain --repo "$repo" "$@" 2>&1); rc=$?
  if [ "$rc" -eq 0 ]; then
    if [ -s "$noted" ] && [ "$(cat "$noted")" != cleared ]; then
      say "machine preflight${scope:+ ($scope)}: fit again"
      preflight_note "$noted" cleared "$re" "$host is fit again${scope:+ for $scope} (machine preflight passed); the drain resumes."
    fi
    return 0
  fi
  printf '%s\n' "$out" | sed 's/^/    /' >> "$LOG"
  fails=$(printf '%s\n' "$out" | grep -E '^  ✗ ' | sed 's/^  ✗ //')
  sig=$(printf '%s\n' "$fails" | sed -nE 's/^([a-z]+):.*/\1/p' | sort | paste -sd, -)
  say "machine preflight${scope:+ ($scope)} FAILED (${sig:-exit $rc}): no train, no main-health check, nothing parked"
  preflight_note "$noted" "${sig:-exit$rc}" "$re" "$host cannot gate${scope:+ $scope}: machine preflight failed ($(printf '%s\n' "$fails" | paste -sd ';' - | cut -c1-600)). The drain launches nothing there until it passes, re-checking every ${OPENWOP_DRAIN_PREFLIGHT_POLL_S:-120}s."
  return 1
}

if [ "$LOOP_MIN" -gt 0 ]; then
  LOCK="$LOG_DIR/drain.lock"
  if ! mkdir "$LOCK" 2>/dev/null; then
    other=$(cat "$LOCK/pid" 2>/dev/null)
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then echo "drain: already looping (pid $other)"; exit 0; fi
    rm -rf "$LOCK"; mkdir "$LOCK" || exit 1
  fi
  echo $$ > "$LOCK/pid"
  trap 'rm -rf "$LOCK"' EXIT
fi

drain_pass() {
trains=0
DEFER=""
# Machine-wide checks first; Docker is per repo (it depends on that tree's lanes).
machine_fit "" "$ROOT" --skip docker || return 4
# Unstick first: merge the default branch into conflicting PRs, retarget stacks
# whose base merged (user decision 2026-11-30). It gates nothing itself.
[ "$DRY" -eq 1 ] || bash "$ROOT/scripts/conflict-sweep.sh" ${ONLY:+--repo "$ONLY"} >/dev/null 2>&1 || true
bash "$ROOT/scripts/bus-queue.sh" --force --reason "drain start" >/dev/null 2>&1 || true
while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  case " ${OPENWOP_DRAIN_SKIP:-} " in *" $name "*) say "$name: skipped (OPENWOP_DRAIN_SKIP)"; continue ;; esac
  # Batch size per repo, because one size does not fit: casavoga's gate is ~30 min
  # per sub-gate and DeckTalk's ~60, so 8 PRs is a 4-8 hour bisect if one reds
  # (measured 2026-11-29: a casavoga 8-PR batch held the single slot for 5 hours).
  case "$name" in
    casavoga) batch=3 ;;
    decktalk) batch=2 ;;
    *) batch="$BATCH" ;;
  esac
  # -e, not -d: a git WORKTREE has `.git` as a file (DeckTalk deploys from one).
  [ -e "$dir/.git" ] || { say "$name: not a checkout, skip"; continue; }
  [ -x "$dir/scripts/merge-train.sh" ] || { say "$name: no merge-train.sh, skip"; continue; }
  cd "$dir" || continue
  git fetch -q --prune origin 2>/dev/null
  base=$(git rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')
  slug=$(git remote get-url origin | sed -E 's#.*github\.com[:/]##; s#\.git$##')
  # `gh` resolves the repo from the remotes and can pick a sibling one (a fork
  # carries an `upstream`): casavoga answered "Could not resolve to a PullRequest
  # with the number of 938" for its OWN PR, and decktalk's selection inherited the
  # PREVIOUS repo because this was set only when launching a train (2026-11-28).
  # Pin it before any gh call in this repo's iteration.
  export GH_REPO="$slug"
  say "── $name ($slug, base $base)"

  # ── ADR 1228: docs-only PRs take the fast lane, never a train ────────────
  # A repo that ships scripts/docs-lane.sh gates each docs-only PR on its own
  # small exact gate (static checks + the tests whose footprint reads the docs)
  # and merges it, before this repo's trains. The listing below is only a cheap
  # PATH prefilter; docs-lane.sh qualifies each PR exactly and refuses (exit 3)
  # anything it cannot carry, which then stays for the train as before.
  #   0 merged · 1 red (parked at its head, like a train culprit) · 3 the train's
  #   4 bare main is red the same way (stop the lane for this repo) · 6 merged,
  #   but main's tree was not the gated tree (reported loudly)
  # OPENWOP_DRAIN_DOCS_LANE=off turns it off.
  if [ "${OPENWOP_DRAIN_DOCS_LANE:-on}" != off ] && [ -x "$dir/scripts/docs-lane.sh" ]; then
    docs_pairs=$(gh pr list --repo "$slug" --state open --json number,isDraft,baseRefName,mergeable,headRefOid,files --limit 200 \
      --jq '[.[]|select((.isDraft|not) and .baseRefName=="'"$base"'" and (.mergeable|test("CONFLICTING")|not) and ((.files|length)>0) and ([.files[].path]|all(test("^(docs/[^ ]+\\.md|STATUS\\.md)$"))))]|map("\(.number):\(.headRefOid)")|join(" ")' 2>>"$LOG") || docs_pairs=""
    DNEVER="${OPENWOP_DRAIN_NEVER:-}"
    [ -r "$HOME/.config/openwop/never-merge" ] && DNEVER="$DNEVER $(sed 's/^#.*//' "$HOME/.config/openwop/never-merge" | tr '\n' ' ')"
    DVOID=""
    [ -r "$HOME/.config/openwop/requests.tsv" ] && DVOID=$(awk -F'\t' -v r="$name" '$1==r && $3=="void"{print $2}' "$HOME/.config/openwop/requests.tsv" | tr '\n' ' ')
    for pr in $docs_pairs; do
      n="${pr%%:*}"; sha="${pr#*:}"
      grep -qx "$name	$n	$sha" "$RED_LIST" && continue
      case " $DNEVER " in *" $name#$n "*|*" $n "*) say "$name: #$n is never-merge — not in the docs lane either"; continue ;; esac
      case " $DVOID " in *" $n "*) say "$name: #$n is VOID on the bus — skipped"; continue ;; esac
      if [ "$DRY" -eq 1 ]; then say "$name: dry-run, #$n looks docs-only (the docs lane would qualify it exactly)"; continue; fi
      dl="$LOG_DIR/drain-$STAMP-$name-docs-$n.log"
      say "$name: docs lane → #$n"
      ( cd "$dir" && env -u OPENWOP_RELEASE_SCHEDULE -u GOOGLE_API_KEY bash scripts/docs-lane.sh "$n" ) > "$dl" 2>&1
      drc=$?
      case "$drc" in
        0) say "$name: #$n merged by the docs lane" ;;
        1) say "$name: #$n is RED in the docs lane — parked at ${sha:0:9}; log $dl"
           printf '%s\t%s\t%s\n' "$name" "$n" "$sha" >> "$RED_LIST"
           bash "$ROOT/scripts/bus-report-issue.sh" "$name" "$n" "$dl" --kind red >/dev/null 2>&1 || true ;;
        3) say "$name: #$n is not for the docs lane ($(grep -E '^docs-lane: #' "$dl" | tail -1 | sed 's/^docs-lane: //')) — left for a train" ;;
        4) say "$name: bare main is red the same way the docs lane saw; no more docs-lane runs for $name this pass; log $dl"; break ;;
        6) say "$name: #$n MERGED, but main's tree was not the gated tree — main is ungated; log $dl"
           bash "$ROOT/scripts/bus-report-issue.sh" "$name" "$n" "$dl" --kind red >/dev/null 2>&1 || true ;;
        *) say "$name: docs lane exit $drc for #$n — left for a train; log $dl" ;;
      esac
    done
  fi

  # Round-robin: at most PER_REPO trains for one repo per pass, so a 115-PR
  # backlog in one repo cannot starve the other five (2026-11-30).
  repo_trains=0
  while [ "$trains" -lt "$MAX_TRAINS" ] && [ "$repo_trains" -lt "${OPENWOP_DRAIN_PER_REPO:-2}" ]; do
    # A failed listing is NOT an empty backlog: a 200-PR query that times out
    # printed nothing, and openwop-app read as "no eligible PRs" (2026-11-30).
    pairs=""; ok=0
    for attempt in 1 2 3; do
      if pairs=$(gh pr list --repo "$slug" --state open --json number,mergeable,changedFiles,baseRefName,isDraft,headRefOid --limit 200 \
          --jq '[.[]|select((.mergeable|test("CONFLICTING")|not) and (.isDraft|not) and .baseRefName=="'"$base"'")]|sort_by(.changedFiles)|map("\(.number):\(.headRefOid)")|join(" ")' 2>>"$LOG"); then
        ok=1; break
      fi
      say "$name: PR listing failed (attempt $attempt) — retrying"; sleep 20
    done
    [ "$ok" -eq 1 ] || { say "$name: PR listing failed 3 times — skipping $name this pass"; break; }
    # A PR that reddened a train at THIS head is skipped until its owner pushes.
    prs=""
    for pr in $pairs; do
      if grep -qx "$name	${pr%%:*}	${pr#*:}" "$RED_LIST"; then continue; fi
      prs="$prs ${pr%%:*}"
    done
    prs="${prs# }"
    # A gate cannot know a user decision. ~/.config/openwop/never-merge names PRs
    # that must NEVER be selected — casavoga#923 is AP-57 ("no privacy publish
    # before counsel"), relayed on the bus 2026-11-29. Filtered before the train.
    NEVER="${OPENWOP_DRAIN_NEVER:-}"
    [ -r "$HOME/.config/openwop/never-merge" ] && NEVER="$NEVER $(sed 's/^#.*//' "$HOME/.config/openwop/never-merge" | tr '\n' ' ')"
    kept=""
    for n in $prs; do
      case " $DEFER " in *" $name#$n "*) continue ;; esac
      case " $NEVER " in
        *" $name#$n "*|*" $n "*) say "$name: #$n is never-merge — skipped"; continue ;;
      esac
      kept="$kept $n"
    done
    prs="${kept# }"

    # ── act on the bus ──────────────────────────────────────────────────────
    # ~/.config/openwop/requests.tsv is produced by bus-actions.sh from notes whose
    # `re` names PR numbers. Two effects:
    #   void  → never selected (a note said do not gate/merge)
    #   ready → selected FIRST, in the order the notes arrived, because that is the
    #           order their owners asked for (a "strictly AFTER #6287" is a real
    #           dependency, and size-sorting breaks it).
    REQ="$HOME/.config/openwop/requests.tsv"
    if [ -r "$REQ" ]; then
      void_prs=$(awk -F'\t' -v r="$name" '$1==r && $3=="void"{print $2}' "$REQ" | tr '\n' ' ')
      # `tac` is GNU and macOS does not ship it — it failed silently, so the READY
      # list was always empty and no request ever reordered a train (2026-11-29).
      if command -v tac >/dev/null 2>&1; then rev="tac"; else rev="tail -r"; fi
      ready_prs=$(awk -F'\t' -v r="$name" '$1==r && $3=="ready"{print $2}' "$REQ" | $rev | tr '\n' ' ')
      newp=""
      for n in $prs; do
        case " $void_prs " in *" $n "*) say "$name: #$n is VOID on the bus — skipped"; continue ;; esac
        newp="$newp $n"
      done
      prs="${newp# }"
      if [ -n "${ready_prs// /}" ]; then
        order=""
        # requests.tsv carries one row per note, so a PR asked for twice is listed
        # twice; a train named "6436 6435 6436 6435" (2026-11-30). Once each.
        for n in $ready_prs; do
          case " $order " in *" $n "*) continue ;; esac
          case " $prs " in *" $n "*) order="$order $n" ;; esac
        done
        for n in $prs; do
          case " $order " in *" $n "*) ;; *) order="$order $n" ;; esac
        done
        [ "${order# }" != "$prs" ] && say "$name: reordered by bus READY requests"
        prs="${order# }"
      fi
    fi
    [ -n "${prs// /}" ] || { say "$name: no eligible PRs left"; break; }
    # Cap AFTER ordering: a READY request must be able to pull in a PR that is
    # larger than the batch's smallest ones (measured 2026-11-29 — the ready set
    # was excluded by a size cap applied before the request was read).
    if [ "$(printf '%s\n' $prs | wc -l | tr -d ' ')" -gt "$batch" ]; then
      prs="$(printf '%s\n' $prs | head -n "$batch" | tr '\n' ' ')"; prs="${prs% }"
    fi
    # The pinned visual lane needs Docker; a train without it reds on the machine.
    e2e_env=""
    if [ "$name" = decktalk ] && [ "${OPENWOP_DRAIN_DECKTALK_E2E:-0}" != 1 ]; then e2e_env="OPENWOP_CI_E2E=0"; fi
    # A subshell, so this repo's e2e setting reaches the check and nothing else.
    if [ "$DRY" -eq 0 ] && ! ( [ -n "$e2e_env" ] && export "${e2e_env?}"; machine_fit "$name" "$dir" --only docker ); then
      say "$name: no $name train this pass and no PR parked (Docker is needed for its pinned e2e lane)"
      break
    fi
    # Bare main first. A red main is no PR's fault: no train, nothing parked.
    if [ "$DRY" -eq 1 ]; then
      sha=$(git rev-parse "origin/$base" 2>/dev/null)
      if row=$(health_cached "$name" "$sha"); then
        say "$name: dry-run, main ${sha:0:9} is ${row%%$'\t'*} on the quick checks (cached)"
      elif row=$(gated_tree_record "$name" "$dir" "$sha"); then
        say "$name: dry-run, main ${sha:0:9}'s tree already passed a full gate ($row); a real pass skips the check"
      else
        say "$name: dry-run, main ${sha:0:9} not checked yet (a real pass checks it before the train)"
      fi
    else
      main_health "$name" "$dir" "$base"; hrc=$?
      if [ "$hrc" -eq 1 ]; then
        say "$name: main ${MAIN_SHA:0:9} is RED on the quick checks (failing step: $MAIN_STEP). No $name train this pass and no PR parked; re-checked when main's tip changes. Log: $MAIN_LOG"
        break
      elif [ "$hrc" -ne 0 ]; then
        say "$name: could not establish that main is green ($MAIN_STEP). No $name train this pass and no PR parked"
        break
      fi
    fi
    say "$name: train $((trains+1)) → $prs"
    bash "$ROOT/scripts/bus-queue.sh" --reason "gating $name: $prs" >/dev/null 2>&1 || true
    if [ "$DRY" -eq 1 ]; then say "$name: dry-run, stopping"; break; fi
    trains=$((trains+1)); repo_trains=$((repo_trains+1))
    tl="$LOG_DIR/drain-$STAMP-$name-$trains.log"
    # shellcheck disable=SC2086
    # decktalk's e2e pixel snapshots cannot render stably on this Mac (never-merge
    # note, 2026-11-29): its gates run without the e2e lane, DISCLOSED in the log
    # and on the bus, until it gates on the PC. Set OPENWOP_DRAIN_DECKTALK_E2E=1 to restore.
    e2e_env=""
    if [ "$name" = decktalk ] && [ "${OPENWOP_DRAIN_DECKTALK_E2E:-0}" != 1 ]; then
      e2e_env="OPENWOP_CI_E2E=0"; say "$name: e2e lane OFF for this train (machine pixels; disclosed)"
    fi
    # The gate must not inherit the drain's own release settings: with
    # OPENWOP_RELEASE_SCHEDULE=always (release.env) test-night-run.sh's "outside the
    # window" case can never pass, and on 2026-12-01 that reddened a whole 8-PR train
    # and every bisect half. GOOGLE_API_KEY: the ai-replay-safety tests refuse it.
    env -u OPENWOP_RELEASE_SCHEDULE -u GOOGLE_API_KEY $e2e_env bash "$HEAVY" "drain:$name" -- bash scripts/merge-train.sh $prs > "$tl" 2>&1
    rc=$?
    # A PR that conflicts with the PRs before it in THIS train is not red: the
    # train stopped before gating. Defer it to the next pass (by then the others
    # have landed and it may merge clean) and re-train the rest now (2026-11-30:
    # #6433 vs scripts/v1-reliance-baseline.json stopped the whole repo).
    # A PR that merged, closed or went draft while this train waited for the slot
    # (2026-11-30: #6427 merged by hand during a 2.8 h wait) is not red either:
    # drop it and re-train the rest now.
    gone=$(grep -oE '^merge-train: #[0-9]+ is (MERGED|CLOSED, not OPEN|a draft)' "$tl" 2>/dev/null | grep -oE '#[0-9]+' | tr -d '#' | head -1)
    if [ "$rc" -ne 0 ] && [ -n "$gone" ]; then
      DEFER="$DEFER $name#$gone"
      say "$name: #$gone is no longer an open, ready PR — dropped from the train"
      continue
    fi
    clash=$(grep -oE '^merge-train: #[0-9]+ did not merge onto' "$tl" 2>/dev/null | grep -oE '[0-9]+' | head -1)
    if [ "$rc" -ne 0 ] && [ -n "$clash" ]; then
      DEFER="$DEFER $name#$clash"
      say "$name: #$clash conflicts with the PRs ahead of it — deferred to the next pass"
      continue
    fi
    # Keep the log dir from eating the disk: one train log hit 1.2 GB on a 97%-full
    # volume (2026-11-29). Cheap, and a full disk fails every job, not one.
    bash "$ROOT/scripts/prune-logs.sh" >/dev/null 2>&1 || true
    if [ "$rc" -ne 0 ]; then
      bash "$ROOT/scripts/bus-queue.sh" --reason "$name train $trains: RED" >/dev/null 2>&1 || true
      culprit=$(grep -oE 'RED, left open: ?#?[0-9]+([ ,#0-9]+)?' "$tl" 2>/dev/null | tail -1 | grep -oE '[0-9]+' | paste -sd ' ' -)
      say "$name: RED (exit $rc) — culprit ${culprit:-unknown}; reporting on the bus now"
      bash "$ROOT/scripts/bus-report-issue.sh" "$name" "${culprit:-?}" "$tl" --kind red >/dev/null 2>&1 || true
      grep -E "^merge-train: (green and handled|RED, left open)|^▶ merged" "$tl" | tail -3 | sed 's/^/    /' | tee -a "$LOG"
      n_batch=$(printf '%s\n' $prs | wc -l | tr -d ' ')
      n_cul=$(printf '%s\n' $culprit | grep -c . )
      if [ -z "$culprit" ] || { [ "$n_batch" -gt 1 ] && [ "$n_cul" -ge "$n_batch" ]; }; then
        say "$name: the whole batch was left open — the machine or main, not a PR. Stopping $name; read $tl"
        break
      fi
      for n in $culprit; do
        sha=$(gh pr view "$n" --repo "$slug" --json headRefOid -q .headRefOid 2>/dev/null)
        [ -n "$sha" ] && printf '%s\t%s\t%s\n' "$name" "$n" "$sha" >> "$RED_LIST"
      done
      say "$name: skipping ${culprit} at their current heads; continuing"
      continue
    fi
    bash "$ROOT/scripts/bus-queue.sh" --reason "$name train $trains: green" >/dev/null 2>&1 || true
    record_gated_tree "$name" "$dir" "$tl"
    grep -E "^▶ merged|^merge-train: green" "$tl" | tail -1 | sed 's/^/    /' | tee -a "$LOG"
  done
done < "$CONFIG"
say "pass done: $trains train(s); log $LOG"
}

if [ "$LOOP_MIN" -gt 0 ]; then
  while :; do
    # Re-read each pass so flipping the setting needs no restart.
    if [ -r "$RELEASE_ENV" ]; then set -a; . "$RELEASE_ENV"; set +a; fi
    if ! in_schedule; then say "schedule=${OPENWOP_RELEASE_SCHEDULE:-night}: outside the window, idle"; sleep $(( LOOP_MIN * 60 )); continue; fi
    drain_pass
    if [ $? -eq 4 ]; then
      say "machine not fit: re-checking in ${OPENWOP_DRAIN_PREFLIGHT_POLL_S:-120}s"
      sleep "${OPENWOP_DRAIN_PREFLIGHT_POLL_S:-120}"; continue
    fi
    say "next pass in ${LOOP_MIN} min"
    sleep $(( LOOP_MIN * 60 ))
  done
else
  drain_pass
fi
