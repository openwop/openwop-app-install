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
# slot never idles (2026-11-30: night-run made one pass, exited at 09:19Z, and 122
# PRs sat with the slot free). It drains at every hour: the night release window was
# retired by user decision (2026-11-30; 2026-12-02 "a 24/7 deploy cycle").
#
# Docs-only PRs (ADR 1228) never ride a train: a repo that ships
# scripts/docs-lane.sh merges each on its own small exact gate first.
#
# RISKY PRs NEED A REVIEW (ADR 1230 correction, 2026-12-06). Before a PR enters a
# train it is classified with the review lane's own rules (scripts/lib/risk-rules.mjs,
# `--lane review`, plus the wide-diff rule), read from the train repo's origin/<base>
# — never from this checkout, whose rules can be stale (stale rules auto-passed #6626
# on 12-04). A risky PR enters only when the commit status `local/review` is
# `success` on its EXACT current head sha; otherwise it is skipped and logged
# ("drain: #N skipped — risky (<areas>), no local/review success on <sha>"). A
# classification that errors skips the PR (fail closed), and so does an origin/<base>
# that git cannot read. Inside the heavy slot, just before merge-train.sh runs, the
# drain re-checks the pause files, each risky PR's head and the local/review status
# on that head; any change stops that train. Every selected head,
# low-risk ones included, also reaches merge-train.sh as OPENWOP_TRAIN_EXPECT_HEADS,
# so it refuses a head that moved since the selection rated it. A repo
# that ships no review lane at origin/<base> (no scripts/review-lane.mjs and no
# scripts/lib/risk-rules.mjs) has nothing to review against and is drained as
# before; one that ships review-lane.mjs WITHOUT the rules fails closed.
# (MEASURED 2026-12-06: the drain trained #6618, a deploy-rollback script PR with
# no review pass, while the release manager was holding it for review.)
#
# PAUSE SWITCH. If $OPENWOP_DRAIN_PAUSE_DIR/drain.pause exists (default dir
# ~/.config/openwop), the drain starts nothing: no conflict sweep, no docs lane, no
# train. A per-repo file drain.pause.<name> (the name in night-repos) pauses that
# repo only. Each is checked before every train, so it takes effect at the next
# selection without a restart, and again inside the heavy slot right before
# merge-train.sh starts, so a pause written while a train waits for the slot stops
# it too. A train already running (merge-train.sh started) finishes. The log says
# "drain: paused by <file> (<first line of the file>)", so write the reason on the
# first line:  echo "51: holding for #6618 review" > ~/.config/openwop/drain.pause
# Remove the file to resume. Commenting a repo out of night-repos still works, and
# still removes it entirely.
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
# The release identity (bus as the SA). OPENWOP_RELEASE_SCHEDULE is IGNORED: there
# is no night window, the drain runs whenever the slot is free (24/7, user decision).
if [ -r "$RELEASE_ENV" ]; then set -a; . "$RELEASE_ENV"; set +a; fi

mkdir -p "$LOG_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$LOG_DIR/drain-$STAMP.log"
RED_LIST="$LOG_DIR/drain-red.tsv"
touch "$RED_LIST"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$LOG"; }
HEAVY="${OPENWOP_HEAVY:-$ROOT/scripts/heavy.sh}"
# The train selection rule, shared with the speculative prover (ADR 1237 P4).
. "$ROOT/scripts/lib/train-compose.sh"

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
  # It queues as a TRAIN, not as `health` (the last class): it is the first step of
  # this repo's next train and runs in about 2 minutes. MEASURED 2026-12-28: as
  # `health` it waited 42 min to 1 h 36 m behind agent and pre-pr jobs before four
  # passes, and once gave up after 4 h, so that pass trained nothing.
  env -u OPENWOP_RELEASE_SCHEDULE -u GOOGLE_API_KEY OPENWOP_HEAVY_CLASS=train \
    bash "$HEAVY" "drain:$name:main-health" -- \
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
# ── a train left its WHOLE batch open: name the failing files and the PRs that touch them ──
# ADR 1253 D6, advisory. A main that is red only in a FULL gate (a wrong value in one
# test) passes the quick checks above, so the drain keeps training on it: each train
# is retried, bisected and left open, and nobody is told which open PRs could fix
# it (2026-12-19: openwop-app main was red 16 h on adr1216-break-it-ledger while
# its two fixes waited in the queue). This posts ONE bus note per main sha with the
# failing files merge-train.sh printed and the open PRs that change what those
# tests load or read (scripts/train-blame.mjs touching). It changes no selection;
# acting on it comes after these notes show the candidates are right.
# OPENWOP_DRAIN_FIXERS=off skips it.
main_red_fixers() { # main_red_fixers <name> <slug> <base> <dir> <train log>
  local name="$1" slug="$2" base="$3" dir="$4" tl="$5" files noted cars out among unknown text json host
  [ "${OPENWOP_DRAIN_FIXERS:-on}" = off ] && return 0
  [ -n "$MAIN_SHA" ] || return 0
  noted="$HEALTH_DIR/$name.fixers.noted"
  grep -qx "$MAIN_SHA" "$noted" 2>/dev/null && return 0
  files=$(sed -n 's/^merge-train: failing files: //p' "$tl" 2>/dev/null | tr ' ' '\n' | grep . | sort -u | paste -sd, -)
  [ -n "$files" ] || { say "$name: the train named no failing files, so no fix candidates"; return 0; }
  cars=$(mktemp "${TMPDIR:-/tmp}/drain-cars.XXXXXX")
  if ! gh pr list --repo "$slug" --state open --limit 200 --json number,files,isDraft,baseRefName \
      --jq '[.[]|select((.isDraft|not) and .baseRefName=="'"$base"'")|{pr:(.number|tostring),changed:[.files[].path]}]' > "$cars" 2>>"$LOG"; then
    say "$name: could not list the open PRs' files, so no fix candidates"; rm -f "$cars"; return 0
  fi
  out=$(node "$ROOT/scripts/train-blame.mjs" touching --root "$dir" --files "$files" --cars-json "$cars" --json 2>>"$LOG")
  rm -f "$cars"
  among=$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write((j.among||[]).map(p=>"#"+p).join(" "))}catch{}' "$out")
  unknown=$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write((j.unknown||[]).join(" "))}catch{}' "$out")
  say "$name: failing files ${files//,/ }; open PRs that touch them: ${among:-none}${unknown:+ (no footprint for: $unknown)}"
  host=$(hostname -s 2>/dev/null || hostname)
  text="origin/$base ${MAIN_SHA:0:12} of $name: a train left its whole batch open, so the fault is the machine or main, not a PR. Failing files: ${files//,/ }. Open PRs that change what those tests load or read: ${among:-none}${unknown:+ (no footprint, so not judged, for: $unknown)}. Advisory (ADR 1253 D6): the drain does not reorder on this."
  json=$(node -e 'console.log(JSON.stringify({kind:"note",from:process.argv[1],to:"*",re:process.argv[2],text:process.argv[3]}))' \
    "drain@$host" "main-red-full $name" "$text") || return 0
  node "$ROOT/scripts/lib/release-bus.mjs" publish "$json" >>"$LOG" 2>&1 || true
  echo "$MAIN_SHA" >> "$noted"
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

# ── the pause switch ────────────────────────────────────────────────────────
PAUSE_DIR="${OPENWOP_DRAIN_PAUSE_DIR:-$HOME/.config/openwop}"
# paused [name] — 0 (and logs why) when the drain, or repo <name>, is paused.
paused() {
  local f
  for f in "$PAUSE_DIR/drain.pause" ${1:+"$PAUSE_DIR/drain.pause.$1"}; do
    [ -e "$f" ] || continue
    say "drain: paused by $f ($(head -n 1 "$f" 2>/dev/null | tr -d '\r' | cut -c1-200))"
    return 0
  done
  return 1
}

# ── risky PRs need local/review = success on their exact head ───────────────
# RULES_FILE is this repo's origin/<base> copy of scripts/lib/risk-rules.mjs,
# extracted per repo per pass (set by load_risk_rules). RULES_MODE: required (the
# repo has a review lane), absent (it has none: no review to require), broken
# (it has a review lane but its rules cannot be read: every PR fails closed).
RISK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/drain-risk.XXXXXX")"
RISK_CACHE="$RISK_TMP/verdicts.tsv"
: > "$RISK_CACHE"
trap 'rm -rf "$RISK_TMP"' EXIT
RULES_FILE=""; RULES_MODE=""; RULES_WHY=""
load_risk_rules() { # load_risk_rules <name> <base>
  RULES_FILE="$RISK_TMP/risk-rules-$1.mjs"; RULES_WHY=""
  # A git read that fails must not make a repo WITH a review lane look like one
  # without: prove origin/<base> is readable before trusting "no such file".
  if ! git rev-parse --verify -q "origin/$2^{tree}" >/dev/null 2>&1; then
    RULES_MODE=broken; RULES_WHY="cannot read origin/$2 (git rev-parse --verify origin/$2^{tree} failed)"
  elif git show "origin/$2:scripts/lib/risk-rules.mjs" > "$RULES_FILE" 2>/dev/null && [ -s "$RULES_FILE" ]; then
    RULES_MODE=required
    # The path rides the env, not argv: risk-rules.mjs's own main-guard reads
    # process.argv[1] and throws on anything that is not a real file path.
    if ! DRAIN_RULES="file://$RULES_FILE" node --input-type=module -e 'const m = await import(process.env.DRAIN_RULES); if (typeof m.classify !== "function") process.exit(3);' >/dev/null 2>&1; then
      RULES_MODE=broken; RULES_WHY="origin/$2:scripts/lib/risk-rules.mjs does not load or exports no classify()"
    fi
  elif git cat-file -e "origin/$2:scripts/review-lane.mjs" 2>/dev/null; then
    RULES_MODE=broken; RULES_WHY="origin/$2 ships scripts/review-lane.mjs but no readable scripts/lib/risk-rules.mjs"
  else
    RULES_MODE=absent
  fi
  case "$RULES_MODE" in
    absent) say "$1: no review lane at origin/$2 (no scripts/lib/risk-rules.mjs); PRs are not risk-checked" ;;
    broken) say "$1: cannot classify PRs: $RULES_WHY — every PR is skipped (fail closed)" ;;
  esac
}
# review_verdict <name> <slug> <n> <sha> — sets VERDICT to "ok" (may enter a train), "pin"
# (risky and reviewed at <sha>: re-check the head in the slot) or "skip". Logs each
# skip once per head per pass; the verdict is cached per (repo, PR, sha). Not
# called in $(…): say() writes to stdout.
review_verdict() {
  local name="$1" slug="$2" n="$3" sha="$4" row names out areas state
  VERDICT=ok
  [ "$RULES_MODE" = absent ] && return 0
  row=$(awk -F'\t' -v r="$name" -v p="$n" -v s="$sha" '$1==r && $2==p && $3==s {v=$4} END {print v}' "$RISK_CACHE")
  [ -n "$row" ] && { VERDICT="$row"; return 0; }
  if [ "$RULES_MODE" = broken ]; then
    say "drain: #$n skipped — cannot classify it ($RULES_WHY)"; row=skip
  elif ! names=$(gh pr diff "$n" --repo "$slug" --name-only 2>>"$LOG") || [ -z "${names//[[:space:]]/}" ]; then
    say "drain: #$n skipped — cannot classify it (gh pr diff --name-only failed or listed no files)"; row=skip
  elif ! out=$(printf '%s\n' "$names" | DRAIN_RULES="file://$RULES_FILE" OPENWOP_BATCH_WIDE_FILES="${OPENWOP_BATCH_WIDE_FILES:-}" node --input-type=module -e '
      const { classify, WIDE_FILES_DEFAULT } = await import(process.env.DRAIN_RULES);
      const fs = await import("node:fs");
      const names = fs.readFileSync(0, "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
      const r = classify(names, { lane: "review", wide: Number(process.env.OPENWOP_BATCH_WIDE_FILES) || WIDE_FILES_DEFAULT });
      const areas = [...r.areas, ...(r.wide ? ["wide"] : [])];
      process.stdout.write(areas.length ? areas.join(",") : "-");' 2>>"$LOG") || [ -z "$out" ]; then
    say "drain: #$n skipped — cannot classify it (the risk rules failed on its file list)"; row=skip
  elif [ "$out" = - ]; then
    row=ok
  else
    areas="$out"
    if ! state=$(gh api "repos/$slug/commits/$sha/status" --jq '[.statuses[] | select(.context == "local/review")][0].state // ""' 2>>"$LOG"); then
      say "drain: #$n skipped — risky ($areas), could not read local/review on $sha"; row=skip
    elif [ "$state" = success ]; then
      say "drain: #$n is risky ($areas) and has local/review success on $sha"; row=pin
    else
      say "drain: #$n skipped — risky ($areas), no local/review success on $sha"; row=skip
    fi
  fi
  printf '%s\t%s\t%s\t%s\n' "$name" "$n" "$sha" "$row" >> "$RISK_CACHE"
  VERDICT="$row"
}
# train_compose_admit <name> <n> — the hook scripts/lib/train-compose.sh asks for
# each PR in the final order, only until the batch is full, so a 100-PR backlog
# costs a batch's worth of gh calls, not 200. Reads the pass's $pairs and $slug;
# appends "<n>:<sha>" to PINS for a risky PR reviewed at its exact head, and to
# HEADS for EVERY admitted PR: a low-risk verdict covers one head too, and a head
# pushed while the train waits for the slot may be risky (#6659 follow-up).
train_compose_admit() {
  local n="$2" sha="" pr
  for pr in $pairs; do [ "${pr%%:*}" = "$n" ] && sha="${pr#*:}"; done
  if [ -z "$sha" ]; then say "drain: #$n skipped — no head sha in the listing"; return 1; fi
  review_verdict "$1" "$slug" "$n" "$sha"
  case "$VERDICT" in
    ok) HEADS="$HEADS $n:$sha"; return 0 ;;
    pin) HEADS="$HEADS $n:$sha"; PINS="$PINS $n:$sha"; return 0 ;;
    *) return 1 ;;
  esac
}
# Runs INSIDE the heavy slot, right before merge-train.sh. A train can wait hours
# for the slot, and the selection's facts can change meanwhile, so it re-asks:
#   exit 10  a pause file appeared (global, or this repo's) — no train starts;
#   exit 9   a risky PR's head is not the head that was reviewed;
#   exit 11  local/review on that pinned head is no longer success.
# Env: DRAIN_PINS="<n>:<sha> …", DRAIN_PAUSE_DIR, DRAIN_REPO_NAME, GH_REPO. Every
# admitted PR's head (HEADS, these pins included) also reaches merge-train.sh as
# OPENWOP_TRAIN_EXPECT_HEADS, so it refuses a head that moved since the selection.
# shellcheck disable=SC2016
PIN_CHECK='for f in "$DRAIN_PAUSE_DIR/drain.pause" "$DRAIN_PAUSE_DIR/drain.pause.$DRAIN_REPO_NAME"; do
  [ -e "$f" ] && { echo "drain-pause: paused by $f ($(head -n 1 "$f" 2>/dev/null | tr -d "\r" | cut -c1-200))"; exit 10; }
done
for p in $DRAIN_PINS; do
  n="${p%%:*}"; s="${p#*:}"
  live=$(gh pr view "$n" --repo "$GH_REPO" --json headRefOid -q .headRefOid 2>/dev/null)
  [ "$live" = "$s" ] || { echo "drain-pin: #$n head is ${live:-unreadable}, not the reviewed $s; not training it"; exit 9; }
  st=$(gh api "repos/$GH_REPO/commits/$s/status" --jq "[.statuses[] | select(.context == \"local/review\")][0].state // \"\"" 2>/dev/null) || st=unreadable
  [ "$st" = success ] || { echo "drain-review: #$n local/review on $s is ${st:-absent}, no longer success; not training it"; exit 11; }
done
unset DRAIN_PINS DRAIN_PAUSE_DIR DRAIN_REPO_NAME
exec "$@"'

if [ "$LOOP_MIN" -gt 0 ]; then
  LOCK="$LOG_DIR/drain.lock"
  if ! mkdir "$LOCK" 2>/dev/null; then
    other=$(cat "$LOCK/pid" 2>/dev/null)
    if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then echo "drain: already looping (pid $other)"; exit 0; fi
    rm -rf "$LOCK"; mkdir "$LOCK" || exit 1
  fi
  echo $$ > "$LOCK/pid"
  trap 'rm -rf "$LOCK" "$RISK_TMP"' EXIT
fi

drain_pass() {
trains=0
DEFER=""
: > "$RISK_CACHE"   # a review posted since the last pass must be seen
# Paused: nothing at all, not even the conflict sweep (it pushes to PR branches).
paused && return 0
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
  # Batch size per repo (scripts/lib/train-compose.sh says why).
  batch="$(train_batch_for "$name")"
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
  paused "$name" && continue
  # The review lane's rules as origin/<base> has them NOW, not this checkout's.
  load_risk_rules "$name" "$base"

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
    # Checked before EVERY train: a pause written mid-pass stops the next one.
    if paused "$name"; then break; fi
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
    # The selection rule (red heads, never-merge, deferrals, bus void/ready, the
    # batch cap) lives in scripts/lib/train-compose.sh, which the Tracegate
    # daemon's speculative prover reads too (ADR 1237 P4): one copy, so the tree
    # it proves is the tree this train builds. The review check (ADR 1230 D5) is
    # its train_compose_admit hook, defined above; it fills PINS.
    PINS=""; HEADS=""
    # A release PR, or one labelled land-alone, trains by itself (train-compose.sh).
    # A failed listing is not "none": a release PR could ride in a mixed batch.
    if ! TRAIN_SOLO="$(train_solo_prs "$slug" "$base" 2>>"$LOG")"; then
      say "$name: could not list release / land-alone PRs — no $name train this pass"; break
    fi
    train_compose "$name" "$pairs" "$batch"; prs="$TRAIN_PRS"
    PINS="${PINS# }"; HEADS="${HEADS# }"
    [ -n "${prs// /}" ] || { say "$name: no eligible PRs left"; break; }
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
    # Numbered across the whole loop, not per pass: $STAMP is the loop's start and
    # $trains restarts at 0 every pass, so a per-pass number made each pass overwrite
    # the last pass's train log (2026-12-28: the 16:09Z train's red log was gone by 17:07Z).
    LOOP_TRAINS=$(( ${LOOP_TRAINS:-0} + 1 ))
    tl="$LOG_DIR/drain-$STAMP-$name-$LOOP_TRAINS.log"
    # shellcheck disable=SC2086
    # decktalk's e2e pixel snapshots cannot render stably on this Mac (never-merge
    # note, 2026-11-29): its gates run without the e2e lane, DISCLOSED in the log
    # and on the bus, until it gates on the PC. Set OPENWOP_DRAIN_DECKTALK_E2E=1 to restore.
    e2e_env=""
    if [ "$name" = decktalk ] && [ "${OPENWOP_DRAIN_DECKTALK_E2E:-0}" != 1 ]; then
      e2e_env="OPENWOP_CI_E2E=0"; say "$name: e2e lane OFF for this train (machine pixels; disclosed)"
    fi
    # The gate must not inherit the drain's own release settings: on 2026-12-01
    # OPENWOP_RELEASE_SCHEDULE=always (release.env) reddened a whole 8-PR train and
    # every bisect half through an old night-window test. This repo no longer reads
    # it, but other drained repos may still carry that test, so it stays unset.
    # GOOGLE_API_KEY: the ai-replay-safety tests refuse it.
    # The PIN_CHECK wrapper re-reads each risky PR's head inside the slot (see above).
    # The remote gate VM (ADR 0863 D9 P6) is turned on per drained repo, by name, in
    # OPENWOP_DRAIN_REMOTE_GATE (space or comma list, e.g. in release.env), never by a
    # machine-wide OPENWOP_REMOTE_GATE=1: the VM is provisioned for one repo's gate.
    remote=0
    case " ${OPENWOP_DRAIN_REMOTE_GATE:+${OPENWOP_DRAIN_REMOTE_GATE//,/ }} " in *" $name "*) remote=1 ;; esac
    # launch_train <remote 0|1> [VAR=value...]: extra env for this one run.
    # A train that gates on the remote VM first does NOT hold the Mac's heavy slot:
    # merge-train.sh takes it only for its installs and a local gate (deps_slot,
    # and `npm run ci` re-execs under heavy.sh), so another repo's gate runs here
    # while the VM gates this one. A local train holds the slot throughout, as before.
    launch_train() {
      local r="$1"; shift
      local slot=(bash "$HEAVY" "drain:$name" --)
      [ "$r" = 1 ] && slot=()
      env -u OPENWOP_RELEASE_SCHEDULE -u GOOGLE_API_KEY $e2e_env DRAIN_PINS="$PINS" OPENWOP_TRAIN_EXPECT_HEADS="$HEADS" \
        DRAIN_PAUSE_DIR="$PAUSE_DIR" DRAIN_REPO_NAME="$name" OPENWOP_REMOTE_GATE="$r" "$@" ${slot[@]+"${slot[@]}"} \
        bash -c "$PIN_CHECK" drain-pin-check bash scripts/merge-train.sh $prs
    }
    launch_train "$remote" > "$tl" 2>&1
    rc=$?
    # ADR 0863 D9 P6: a red on the remote gate VM is final and never bisects, so a
    # red batch of several PRs names every PR and the check below would read it as
    # "the machine or main" and re-select the same batch next pass, for ever.
    # merge-train.sh's own advice is to re-run it locally, where it bisects: do that
    # once, now, and judge the train by the local run. A one-PR batch needs no
    # bisect: its remote red names its culprit and is parked as usual.
    if [ "$rc" -ne 0 ] && [ "$remote" = 1 ] && grep -q 'RED on the remote gate' "$tl" 2>/dev/null \
       && [ "$(printf '%s\n' $prs | grep -c .)" -gt 1 ]; then
      rtl="${tl%.log}-local.log"
      say "$name: RED on the remote gate VM, which does not bisect — re-running the same train locally to find the culprit (remote log $tl)"
      launch_train 0 > "$rtl" 2>&1
      rc=$?; tl="$rtl"
    fi
    if [ "$rc" -eq 10 ] && grep -qE '^drain-pause:' "$tl"; then
      say "drain: $(grep -E '^drain-pause:' "$tl" | head -1 | sed 's/^drain-pause: //') — written while the train waited for the slot; it did not start"
      break
    fi
    moved=$(grep -oE '^drain-pin: #[0-9]+' "$tl" 2>/dev/null | grep -oE '[0-9]+' | head -1)
    if [ "$rc" -eq 9 ] && [ -n "$moved" ]; then
      DEFER="$DEFER $name#$moved"
      say "$name: #$moved's head moved after its review check — dropped from the train; $(grep -E '^drain-pin:' "$tl" | head -1)"
      continue
    fi
    unrev=$(grep -oE '^drain-review: #[0-9]+' "$tl" 2>/dev/null | grep -oE '[0-9]+' | head -1)
    if [ "$rc" -eq 11 ] && [ -n "$unrev" ]; then
      DEFER="$DEFER $name#$unrev"
      say "$name: #$unrev's review changed while the train waited — dropped from the train; $(grep -E '^drain-review:' "$tl" | head -1)"
      continue
    fi
    # merge-train.sh's own read (OPENWOP_TRAIN_EXPECT_HEADS) caught a move after the check.
    late=$(grep -oE '^merge-train: #[0-9]+ head is [0-9a-f]+, not the expected' "$tl" 2>/dev/null | grep -oE '#[0-9]+' | tr -d '#' | head -1)
    if [ "$rc" -ne 0 ] && [ -n "$late" ]; then
      DEFER="$DEFER $name#$late"
      say "$name: #$late's head moved after it was selected (merge-train refused it) — dropped from the train"
      continue
    fi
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
        main_red_fixers "$name" "$slug" "$base" "$dir" "$tl"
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
    # Re-read each pass so a changed release.env needs no restart.
    if [ -r "$RELEASE_ENV" ]; then set -a; . "$RELEASE_ENV"; set +a; fi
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
