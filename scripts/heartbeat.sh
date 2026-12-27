#!/usr/bin/env bash
# One heartbeat: drain a little, deploy what is owed, publish the queue, exit.
#
# WHY A SCRIPT AND NOT A SESSION. An agent session ends when its turn ends; it cannot
# keep itself awake. A timer plus a bounded script can, and ADR 1166 P4 made the release
# pass a script for exactly that reason (it runs 24/7; there is no night window).
# The agent's job on a heartbeat is judgement (read a red), not liveness.
#
# BOUNDED BY CONSTRUCTION: one small batch per repo per tick, one deploy, then exit.
# launchd runs it again. Nothing here loops, so a stuck gate cannot wedge the timer.
#
# Usage: scripts/heartbeat.sh [--repo name] [--dry-run] [--max-repos N]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
CONFIG="${OPENWOP_NIGHT_CONFIG:-$CFG/night-repos}"
LOG="$CFG/night-reports/heartbeat.log"
mkdir -p "$CFG/night-reports"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$LOG"; }

DRY=0; ONLY=""; MAX_REPOS="${OPENWOP_HEARTBEAT_MAX_REPOS:-2}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) ONLY="${2:?}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --max-repos) MAX_REPOS="${2:?}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "heartbeat: unknown arg $1" >&2; exit 2 ;;
  esac
done

[ -r "$CONFIG" ] || { say "no repo list at $CONFIG"; exit 0; }

# Credentials first: every task below needs the bus and gcloud.
if [ -r "$CFG/release.env" ]; then set -a; . "$CFG/release.env"; set +a; fi
# A gate must not inherit provider keys (fixtures refuse a dirty environment).
unset GOOGLE_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY MINIMAX_API_KEY
export OPENWOP_SESSION_NAME="${OPENWOP_SESSION_NAME:-heartbeat@$(hostname -s 2>/dev/null || hostname)}"
export PYTHONDONTWRITEBYTECODE=1
# Gate Node first, /usr/sbin present: a `bash -lc` launchd job got Homebrew Node 23
# first and no lsof/sysctl, and every gate self-test reddened (2026-11-30).
NVM_NODE="${OPENWOP_GATE_NODE_BIN:-$HOME/.nvm/versions/node/v22.13.1/bin}"
[ -d "$NVM_NODE" ] && PATH="$NVM_NODE:$PATH"
PATH="$PATH:/usr/sbin:/sbin"
export PATH
# No release window: trains, merges and deploys run 24/7 whenever the heavy slot is
# free (user decision 2026-11-30; 2026-12-02 "a 24/7 deploy cycle").
# OPENWOP_RELEASE_SCHEDULE, if release.env still sets it, is IGNORED.

cd "$ROOT" || exit 1

# The status the release manager owes every session, posted on change only:
# what holds the slot, what is red and whose move it is, which deploys failed.
report_status() {
  local reds fails holder body h last
  holder=$(bash scripts/heavy.sh --status 2>/dev/null | sed -n 's/^holder: //p' | head -1)
  reds=$(awk -F'\t' 'NF>=2{print $1"#"$2}' "$CFG/night-reports/drain-red.tsv" 2>/dev/null | sort -u | paste -sd ' ' -)
  fails=$(awk -F'\t' 'NF>=2{print $1"@"$2" (exit "$3")"}' "$CFG/night-reports/deploy-failed.tsv" 2>/dev/null | sort -u | paste -sd ' ' -)
  body="RELEASE STATUS — 24/7; slot ${holder:-?}."
  if [ -n "$reds" ]; then
    body="$body ACTION NEEDED (PR owners): red and left open at their current heads, skipped until you push a fix: $reds. Read the pr-issue note for each."
  fi
  if [ -n "$fails" ]; then
    body="$body ACTION NEEDED (repo sessions): deploy FAILED for $fails; the log is night-reports/heartbeat-deploy-<repo>.log on $(hostname -s)."
  fi
  [ -z "$reds$fails" ] && body="$body Nothing red, no failed deploys."
  h=$(printf '%s' "$reds|$fails" | shasum | cut -c1-12)
  last=$(cat "$CFG/night-reports/.status-hash" 2>/dev/null)
  [ "$h" = "$last" ] && return 0
  [ "$DRY" -eq 1 ] && { say "would post: $body"; return 0; }
  node "$ROOT/scripts/lib/release-bus.mjs" note --from "$OPENWOP_SESSION_NAME" --to '*' --re release-status -- "$body" >/dev/null 2>&1 \
    && printf '%s' "$h" > "$CFG/night-reports/.status-hash"
  say "status posted: $body"
}
bash scripts/prune-logs.sh >/dev/null 2>&1 || true

# 1. READ the bus. This is the step that gets skipped under time pressure and it is
#    the one that produces the worst failures (a "do not gate" left unread).
scripts/bus-inbox.sh --name "$OPENWOP_SESSION_NAME" >/dev/null 2>&1 || true
scripts/bus-actions.sh >/dev/null 2>&1 || true
# 1b. RECONCILE: the bus's claim about an inbound PR against its live state. A note
#     says "READY" once; the branch then gains a conflict, lands, or is closed. Acting
#     on the stale claim wastes a gate, and a stale HOLD outliving a merge is worse.
scripts/bus-reconcile.sh --post >/dev/null 2>&1 || true

# ADR 1253 P0: share this machine's per-stage gate timings, so any machine can read
# the baseline. merge-train.sh pushes when a train starts, but a hand-run landing
# never calls it, and on 2026-12-19 nothing had ever been pushed. Once an hour;
# push always exits 0, and the tick does not wait on its result.
SHARE_STAMP="$CFG/night-reports/.stage-times-pushed"
if [ "$DRY" -eq 0 ] && [ -z "$(find "$SHARE_STAMP" -mmin -60 2>/dev/null)" ]; then
  node "$ROOT/scripts/stage-times-share.mjs" push >/dev/null 2>&1 || true
  touch "$SHARE_STAMP"
fi

# 1c. REPORT: post the release status and every action a repo session owes (a red
#     PR left open, a failed deploy) to the bus. Throttled: posts only on change.
report_status

# 2. Is anything already running? Then this tick starts no TRAIN — a second train
#    would only queue. Deploys still go (step 3): since ADR 1232 D1 they never take
#    the heavy slot at all, and wait only for another deploy to the same server.
# Captured, not piped into `grep -q`: under pipefail, grep exiting at the first
# match SIGPIPEs heavy.sh and the pipeline reads as "busy". It read "busy" on
# every tick from 10:10Z to 11:32Z on 2026-11-30 with the slot free.
slot_status=$(bash scripts/heavy.sh --status 2>/dev/null)
case "$slot_status" in
  *"holder: free"*) ;;
  *) say "slot busy — no train this tick"; ONLY_DEPLOY=1; SLOT_BUSY=1 ;;
esac
# The continuous drain (launchd dev.openwop.drain) owns trains while it is alive;
# the heartbeat then only reads, reports and deploys.
drain_pid=$(cat "$CFG/night-reports/drain.lock/pid" 2>/dev/null)
if [ -n "$drain_pid" ] && kill -0 "$drain_pid" 2>/dev/null; then
  say "drain loop live (pid $drain_pid) — it gates; heartbeat skips trains"
  ONLY_DEPLOY=1
fi

slug_for() {
  case "$1" in
    openwop-app) echo openwop/openwop-app ;;
    myndhyve) echo myndhyve/myndhyve-app ;;
    kicktodo) echo kicktodo/kicktodo ;;
    *) echo "davidscotttufts/$1" ;;
  esac
}

started=0
[ "${ONLY_DEPLOY:-0}" -eq 1 ] || while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  [ "$started" -ge "$MAX_REPOS" ] && break
  case " ${OPENWOP_HEARTBEAT_SKIP:-} " in *" $name "*) continue ;; esac
  [ -e "$dir/.git" ] || continue
  [ -x "$dir/scripts/merge-train.sh" ] || continue

  base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')
  [ -n "$base" ] || continue
  # Small batch: a heartbeat should finish well inside its interval.
  batch="${OPENWOP_HEARTBEAT_BATCH:-1}"
  prs=$(gh pr list --repo "$(slug_for "$name")" --state open --limit 200 \
        --json number,mergeable,isDraft,baseRefName,changedFiles \
        --jq '[.[]|select((.mergeable|test("CONFLICTING")|not) and (.isDraft|not) and .baseRefName=="'"$base"'")]|sort_by(.changedFiles)|map(.number)|join(" ")' 2>/dev/null)
  [ -n "${prs// /}" ] || continue
  # never-merge + void from the bus, same rules as the drain.
  NEVER="${OPENWOP_DRAIN_NEVER:-}"
  [ -r "$CFG/never-merge" ] && NEVER="$NEVER $(sed 's/^#.*//' "$CFG/never-merge" | tr '\n' ' ')"
  [ -r "$CFG/requests.tsv" ] && NEVER="$NEVER $(awk -F'\t' -v n="$name" '$1==n && $3=="void"{print $2}' "$CFG/requests.tsv" | tr '\n' ' ')"
  kept=""
  for n in $prs; do
    case " $NEVER " in *" $name#$n "*|*" $n "*) continue ;; esac
    kept="$kept $n"
  done
  prs=$(printf '%s\n' ${kept# } | head -n "$batch" | tr '\n' ' ')
  [ -n "${prs// /}" ] || continue

  say "$name: gating $prs"
  [ "$DRY" -eq 1 ] && { started=$((started+1)); continue; }
  bash scripts/bus-queue.sh --reason "heartbeat gating $name: $prs" >/dev/null 2>&1 || true
  tl="$CFG/night-reports/heartbeat-$name.log"
  # shellcheck disable=SC2086
  OPENWOP_CI_E2E="${OPENWOP_CI_E2E:-0}" bash scripts/heavy.sh "heartbeat:$name" -- \
    bash "$dir/scripts/merge-train.sh" $prs > "$tl" 2>&1
  rc=$?
  started=$((started+1))
  if [ "$rc" -eq 0 ]; then
    merged=$(grep -oE '^▶ merging #[0-9]+' "$tl" 2>/dev/null | grep -oE '[0-9]+' | tr '\n' ' ')
    say "$name: GREEN — merged ${merged:-?}"
    # Progress on the bus, naming what landed: counts alone cannot be audited.
    node "$ROOT/scripts/lib/release-bus.mjs" note \
      --from "${OPENWOP_SESSION_NAME:-heartbeat}" --to '*' --re progress \
      -- "MERGED on $name via heartbeat: ${merged:-?} (tree-gated)" 2>/dev/null | tail -0
  else
    # IMMEDIATE: a red is no use to its owner as a line in a later digest.
    culprit=$(grep -oE 'RED, left open: ?#?[0-9]+([ ,#0-9]+)?' "$tl" 2>/dev/null | tail -1 | grep -oE '[0-9]+' | paste -sd ' ' -)
    say "$name: RED (exit $rc) — culprit ${culprit:-unknown}, reported now"
    bash "$ROOT/scripts/bus-report-issue.sh" "$name" "${culprit:-?}" "$tl" --kind red >/dev/null 2>&1 || true
  fi
  bash scripts/bus-queue.sh --reason "$name heartbeat: $([ "$rc" -eq 0 ] && echo green || echo red)" >/dev/null 2>&1 || true
  bash scripts/prune-logs.sh >/dev/null 2>&1 || true
done < "$CONFIG"

# 2b. GATE a smash-held repo (ADR 1210 D3). smash-gate.sh lifts a deploy hold on
#     green, but nothing ran it, so bookai's hold stood from 2026-11-30 on. At most
#     ONE gate per tick, only when the slot is free and no train started above,
#     oldest hold first. A live drain loop does NOT stop it: the drain owns trains,
#     not smash gates, and since the drain runs 24/7 (2026-12-20) waiting for "no
#     drain" meant no smash hold was ever gated (casavoga, 2026-12-20..24).
#     A hold written by a PERSON ("held by …") is a decision, not a pending gate:
#     it is never gated or cleared here. A red gate keeps the hold, is reported
#     once, and is not retried until the repo's main moves (smash-gate-red.tsv).
SMASH_HOLDS="$CFG/night-reports/smash-hold"
SMASH_RED="$CFG/night-reports/smash-gate-red.tsv"
smash_pick=""; smash_pick_dir=""; smash_pick_at=""; smash_pick_tip=""
while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  hold="$SMASH_HOLDS/$name"
  [ -f "$hold" ] || continue
  content=$(cat "$hold" 2>/dev/null)
  case "$content" in
    "smash "*) ;;
    *) say "$name: manual hold — not auto-gated"; continue ;;
  esac
  [ -e "$dir/.git" ] || continue
  base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')
  [ -n "$base" ] || continue
  git -C "$dir" fetch -q origin 2>/dev/null || true
  tip=$(git -C "$dir" rev-parse "origin/$base" 2>/dev/null)
  [ -n "$tip" ] || continue
  if awk -F'\t' -v n="$name" -v t="$tip" '$1==n && $2==t {f=1} END {exit !f}' "$SMASH_RED" 2>/dev/null; then
    say "$name: smash gate red at ${tip:0:9} — not retried until main moves"
    continue
  fi
  # Oldest first: the hold's own "smash <ISO time>", else the file's mtime.
  at=$(printf '%s' "$content" | awk 'NR==1{print $2}')
  case "$at" in [0-9][0-9][0-9][0-9]-*) ;; *) at=$(date -u -r "$hold" +%FT%TZ 2>/dev/null) ;; esac
  if [ -z "$smash_pick" ] || [[ "$at" < "$smash_pick_at" ]]; then
    smash_pick="$name"; smash_pick_dir="$dir"; smash_pick_at="$at"; smash_pick_tip="$tip"
  fi
done < "$CONFIG"

if [ -n "$smash_pick" ]; then
  if [ "${OPENWOP_HEARTBEAT_SMASH_GATE:-on}" = off ]; then
    say "$smash_pick: smash hold — auto-gate off (OPENWOP_HEARTBEAT_SMASH_GATE=off)"
  elif [ "${SLOT_BUSY:-0}" -eq 1 ] || [ "$started" -gt 0 ]; then
    say "$smash_pick: smash hold — gate waits for a free tick"
  elif [ "$DRY" -eq 1 ]; then
    say "$smash_pick: would gate the smashed main at ${smash_pick_tip:0:9}"
  else
    say "$smash_pick: gating the smashed main at ${smash_pick_tip:0:9} (smash hold since $smash_pick_at)"
    mkdir -p "$CFG/night-reports/smash"
    sl="$CFG/night-reports/heartbeat-smash-gate-$smash_pick.log"
    bash scripts/bus-queue.sh --reason "heartbeat smash-gating $smash_pick" >/dev/null 2>&1 || true
    OPENWOP_CFG_DIR="$CFG" bash scripts/heavy.sh "heartbeat:smash-gate:$smash_pick" -- \
      bash "$ROOT/scripts/smash-gate.sh" "$smash_pick" "$smash_pick_dir" > "$sl" 2>&1
    rc=$?
    started=$((started+1))
    if [ "$rc" -eq 0 ] && [ ! -e "$SMASH_HOLDS/$smash_pick" ]; then
      say "$smash_pick: smash gate GREEN — deploy hold lifted"
      if [ -f "$SMASH_RED" ]; then
        awk -F'\t' -v n="$smash_pick" '$1!=n' "$SMASH_RED" > "$SMASH_RED.tmp" && mv "$SMASH_RED.tmp" "$SMASH_RED"
      fi
      node "$ROOT/scripts/lib/release-bus.mjs" note --from "$OPENWOP_SESSION_NAME" --to '*' --re "smash-gate:$smash_pick" \
        -- "SMASH GATE GREEN on $smash_pick via heartbeat: deploy hold lifted" >/dev/null 2>&1 || true
    else
      # Gated sha: what smash-gate printed it gated, else the tip we read. Keyed on
      # main's sha, so the same red is reported once and retried only on a new main.
      gsha=$(sed -n 's/.*GATING \([0-9a-f]\{7,\}\).*/\1/p' "$CFG/night-reports/smash/$smash_pick.gate.log" 2>/dev/null | head -1)
      [ -n "$gsha" ] || gsha="$smash_pick_tip"
      [ "$rc" -eq 0 ] && why="green but the hold is still there" || why="exit $rc"
      say "$smash_pick: smash gate RED ($why) at ${gsha:0:9} — hold kept, reported now, not retried until main moves"
      printf '%s\t%s\t%s\n' "$smash_pick" "$smash_pick_tip" "$(date -u +%FT%TZ)" >> "$SMASH_RED"
      [ "$gsha" != "$smash_pick_tip" ] && printf '%s\t%s\t%s\n' "$smash_pick" "$gsha" "$(date -u +%FT%TZ)" >> "$SMASH_RED"
      node "$ROOT/scripts/lib/release-bus.mjs" note --from "$OPENWOP_SESSION_NAME" --to '*' --re "smash-gate:$smash_pick" \
        -- "SMASH GATE RED on $smash_pick at ${gsha:0:9} ($why): deploys stay held. Retried when main moves. Logs: night-reports/smash/$smash_pick.gate.log and $sl on $(hostname -s)." >/dev/null 2>&1 || true
    fi
    bash scripts/bus-queue.sh --reason "$smash_pick smash gate: $([ "$rc" -eq 0 ] && echo green || echo red)" >/dev/null 2>&1 || true
  fi
fi

# 3. DEPLOY what is owed — only where the USER wrote an approval file. Holding a
#    slot, a role or a queue position is not an approval, so an agent must never
#    create this file; the operator writes it once per repo (see the runbook).
deployed=0
while IFS='=' read -r name dir; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${dir:-}" ] || continue
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  [ -r "$CFG/approvals/$name" ] || continue
  [ -f "${dir%/}-deploy/scripts/deploy.sh" ] || continue
  # A smash merge (user decision 2026-11-30, option A) lands PRs on quick checks
  # only; the repo's deploys wait until a full gate on the smashed main is green.
  if [ -e "$CFG/night-reports/smash-hold/$name" ]; then say "$name: deploy held — smashed main not yet gated"; continue; fi
  pend=$(cat "$CFG/night-reports/deploy-pending/$name" 2>/dev/null)
  if [ -n "$pend" ] && kill -0 "$pend" 2>/dev/null; then continue; fi
  base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')
  git -C "$dir" fetch -q origin 2>/dev/null || true
  tip=$(git -C "$dir" rev-parse --short=7 "origin/$base" 2>/dev/null)
  # The base URL comes from the repo's own deploy.env (BASE=…), never a guess: the
  # domains are app.openwop.dev, myndhyve.ai, decktalk.co, bookai.openwop.dev,
  # casavoga.com, kicktodo.com — a `$name.com` rule is wrong for half of them.
  base_url=$(sed -n 's/^BASE=//p' "$dir/scripts/deploy.env" 2>/dev/null | head -1)
  [ -n "$base_url" ] || { say "$name: no BASE in deploy.env — cannot check live, skipping deploy"; continue; }
  live=$(curl -sS -m 20 "${base_url%/}/api/readiness?cb=$(date +%s)" 2>/dev/null | sed -n 's/.*"commit":"\([0-9a-f]\{7\}\).*/\1/p' | head -1)
  if [ -n "$live" ] && [ "$live" = "$tip" ]; then continue; fi
  # An unreadable live commit is not "owed": unattended, it would redeploy the same
  # tip every tick (bookai answers 503 with no stamp). Report it; a person decides.
  if [ -z "$live" ]; then say "$name: live commit unreadable at $base_url — not deploying unattended"; continue; fi
  # A tip whose deploy already FAILED is not retried every tick: it waits for a
  # new tip or a person (the failure is already on the bus).
  if awk -F'\t' -v n="$name" -v t="$tip" '$1==n && $2==t {f=1} END {exit !f}' "$CFG/night-reports/deploy-failed.tsv" 2>/dev/null; then
    continue
  fi
  # After a smash merge, hold until a full gate covers every smash-merged commit
  # (2026-11-30: a gate that started before a second smash pass must not release
  # that pass). Once it does, later commits land through tree-gated trains, so the
  # tip need not equal the gated sha (2026-12-02: held forever on that rule).
  if ! why=$(OPENWOP_CFG_DIR="$CFG" bash "$ROOT/scripts/lib/smash-deploy-gate.sh" "$name" "$dir" "origin/$base"); then
    say "$name: deploy held — $why"; continue
  fi
  say "$name: deploy owed (live ${live:-?} -> $tip), approval present — queueing it (it waits only for a deploy to the same target)"
  deployed=$((deployed+1))
  [ "$DRY" -eq 1 ] && continue
  # Detached: it may wait behind another deploy to the same target (ADR 1232 D1:
  # never behind tests). deploy-queued.sh re-reads the tip and the live commit
  # once its turn comes. The plist sets
  # AbandonProcessGroup so launchd does not kill it when this tick exits.
  nohup bash "$ROOT/scripts/deploy-queued.sh" "$name" "$dir" >> "$CFG/night-reports/heartbeat-launchd.log" 2>&1 &
done < "$CONFIG"

[ "$started" -eq 0 ] && [ "$deployed" -eq 0 ] && say "nothing to do this tick"
exit 0
