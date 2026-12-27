#!/usr/bin/env bash
# Queue one repo's deploy behind other deploys to the SAME servers only, and
# decide WHAT to ship once its turn comes.
#
# WHY (ADR 1232 D1). This used to wait in the machine-wide heavy slot, behind
# every train, main-health check and agent test run on the Mac. MEASURED
# 2026-12-03: the openwop-app deploy queued at 05:25Z, gave up after four
# hours, and ran only after another 33-minute wait; deploy waits of 28–40 min
# were the norm. A deploy of an already-gated main commit needs mutual
# exclusion against other deploys to the same server, not against tests: the
# backend image builds remotely, and the one local build (the frontend) now
# runs at reduced priority so it cannot starve a running gate.
#
# So this waits only for:
#   1. a local per-target lock, so two deploys from THIS machine to one server
#      never overlap even when the release bus is unreachable; and
#   2. the ADR 0991 D9 per-target release-bus lease (bounded; fail-CLOSED here,
#      as an unattended deploy, since 2026-12-22), so a
#      deploy from another machine to the same server goes first.
# Then, and only then, it fetches, moves the repo's deploy worktree to its
# release branch tip, re-reads the live commit, and does nothing if that tip is
# already live (the deploy it waited behind may have shipped it). The smash-hold
# rule is re-read after the wait as well. heartbeat.sh starts it detached, one
# per repo; a pending marker stops a second copy queueing behind the first.
#
# Usage: scripts/deploy-queued.sh <name> <repo-dir>
# Result: night-reports/heartbeat-deploy-<name>.log; a failure is appended to
# night-reports/deploy-failed.tsv and reported on the bus at once.
#
# Environment:
#   OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S  wait for this machine's own same-target
#                                    deploy (default 3600; then give up, exit 0,
#                                    the next heartbeat re-queues it)
#   OPENWOP_DEPLOY_BUILD_PRIORITY    nice (default) | background | normal: the
#                                    priority of the local npm ci and frontend build
#   OPENWOP_DEPLOY_VIA_HEAVY_SLOT=1  the old behaviour: wait in the heavy slot
#                                    (the off switch for ADR 1232 D1)
set -uo pipefail
# Unattended: the bus acquire (here and in the deploy.sh this starts) fails CLOSED.
# An unreadable bus or a same-target wait at its bound returns 75, read below as
# "gave up waiting", instead of deploying beside another machine (2026-12-21/22).
export OPENWOP_DEPLOY_UNATTENDED=1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
name="${1:?name}"; dir="${2:?repo dir}"
ddir="${dir%/}-deploy"
REPORTS="$CFG/night-reports"
PENDING="$REPORTS/deploy-pending/$name"
LOG="$REPORTS/heartbeat-deploy-$name.log"
LOCKS="${OPENWOP_DEPLOY_LOCK_DIR:-$REPORTS/deploy-target-locks}"
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$REPORTS/heartbeat.log"; }

mkdir -p "$REPORTS/deploy-pending" "$LOCKS"
other=$(cat "$PENDING" 2>/dev/null)
if [ -n "$other" ] && [ "$other" != "$$" ] && kill -0 "$other" 2>/dev/null; then
  echo "deploy-queued: $name already queued (pid $other)"; exit 0
fi
echo $$ > "$PENDING"
trap 'rm -f "$PENDING"' EXIT

[ -f "$ddir/scripts/deploy.sh" ] || { say "$name: no deploy worktree at $ddir"; exit 1; }
base_url=$(sed -n 's/^BASE=//p' "$dir/scripts/deploy.env" 2>/dev/null | head -1)
[ -n "$base_url" ] || { say "$name: no BASE in deploy.env — cannot check live, not deploying"; exit 1; }

[ -e "$REPORTS/smash-hold/$name" ] && { say "$name: deploy held — smashed main not yet gated"; exit 0; }

# The servers this deploy touches, derived from the repo's own deploy.env exactly
# as deploy.sh derives them (scripts/lib/release-bus.sh), so both name them alike.
targets=""
if [ -f "$ROOT/scripts/lib/release-bus.sh" ]; then
  targets=$( set -a; . "$dir/scripts/deploy.env" >/dev/null 2>&1; set +a
             . "$ROOT/scripts/lib/release-bus.sh"; release_bus_targets backend frontend )
fi

prio() { # prio <cmd…>: run at OPENWOP_DEPLOY_BUILD_PRIORITY
  case "${OPENWOP_DEPLOY_BUILD_PRIORITY:-nice}" in
    background) if command -v taskpolicy >/dev/null 2>&1; then taskpolicy -b "$@"; else nice -n 15 "$@"; fi ;;
    normal|off) "$@" ;;
    *) nice -n 10 "$@" ;;
  esac
}

# Everything that decides what ships runs AFTER the waits.
decide_and_deploy() {
  set -uo pipefail
  local base tip live why npm_cmd ws
  base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD 2>/dev/null | sed 's#^origin/##')
  git -C "$ddir" fetch -q origin || return 1
  tip=$(git -C "$ddir" rev-parse --short=7 "origin/$base") || return 1
  live=$(curl -sS -m 20 "${base_url%/}/api/readiness?cb=$(date +%s)" 2>/dev/null | sed -n 's/.*"commit":"\([0-9a-f]\{7\}\).*/\1/p' | head -1)
  if [ -n "$live" ] && [ "$live" = "$tip" ]; then echo "ALREADY_LIVE $tip"; return 0; fi
  # Smash rule (scripts/lib/smash-deploy-gate.sh): held while any smash-merged commit
  # is not covered by a green full gate; re-read here because the tip moved while
  # this waited.
  if ! why=$(OPENWOP_CFG_DIR="$CFG" bash "$ROOT/scripts/lib/smash-deploy-gate.sh" "$name" "$ddir" "origin/$base"); then
    echo "ALREADY_LIVE held: $why"; return 0
  fi
  [ -e "$CFG/night-reports/smash-hold/$name" ] && { echo "ALREADY_LIVE held by smash"; return 0; }
  echo "deploying $name $tip (live ${live:-?}) at $(date -u +%FT%TZ)"
  git -C "$ddir" checkout -q --detach "origin/$base" || return 1
  # The deploy worktree's deploy.env is a COPY and goes stale (2026-11-30: it
  # lacked the smoke + auto-rollback lines). The repo's own file is the source.
  cmp -s "$dir/scripts/deploy.env" "$ddir/scripts/deploy.env" || cp "$dir/scripts/deploy.env" "$ddir/scripts/deploy.env"
  chmod 600 "$ddir/scripts/deploy.env"
  # Reinstall a workspace whose lockfile moved since its last install. Backend under
  # npm 10.9.8: newer npm drops optional transitive deps (CLAUDE.md, ADR 0739).
  for ws in backend/typescript frontend/react; do
    [ -f "$ddir/$ws/package-lock.json" ] || continue
    if [ ! -f "$ddir/$ws/node_modules/.package-lock.json" ] || [ "$ddir/$ws/package-lock.json" -nt "$ddir/$ws/node_modules/.package-lock.json" ]; then
      npm_cmd="npm"
      [ "$ws" = backend/typescript ] && npm_cmd="npx -y npm@10.9.8"
      # shellcheck disable=SC2086
      ( cd "$ddir/$ws" && prio $npm_cmd ci --no-audit --no-fund ) || return 1
    fi
  done
  # deploy.sh takes the per-target bus lease itself; it must not queue behind
  # ours (the lease of the run that started it). OPENWOP_DEPLOY_BUILD_PRIORITY
  # reaches its frontend build.
  ( cd "$ddir" && OPENWOP_RELEASE_BUS_PARENT="${BUS_ID:-}${OPENWOP_RELEASE_BUS_PARENT:+,$OPENWOP_RELEASE_BUS_PARENT}" \
      OPENWOP_DEPLOY_BUILD_PRIORITY="${OPENWOP_DEPLOY_BUILD_PRIORITY:-nice}" bash scripts/deploy.sh )
}

# Local per-target locks (scripts/lib/deploy-target-lock.sh): the same locks
# deploy.sh takes, which its child deploy.sh inherits from us.
if [ -f "$ROOT/scripts/lib/deploy-target-lock.sh" ]; then
  # shellcheck source=lib/deploy-target-lock.sh
  . "$ROOT/scripts/lib/deploy-target-lock.sh"
else  # fixtures that copy only this script
  deploy_target_lock() { return 0; }; deploy_target_unlock() { return 0; }
fi

run_queued() {
  local rc
  trap 'deploy_target_unlock' EXIT
  deploy_target_lock "$LOCKS" "$name" "$targets" || return $?
  if [ -n "$targets" ] && [ -f "$ROOT/scripts/lib/release-bus.sh" ]; then
    # shellcheck source=lib/release-bus.sh
    . "$ROOT/scripts/lib/release-bus.sh"
    BUS_ID="deployq-$(hostname -s 2>/dev/null || hostname)-$$"
    no_end_event() { return 0; }
    # Chains onto the lock-release trap above. Waits only for a live release on
    # one of these targets; bounded by OPENWOP_DEPLOY_QUEUE_MAX_MIN and fail-open.
    release_bus_acquire_hold "$BUS_ID" deploy no_end_event --targets "$targets" --expected-min 45 --ttl-min 105 || return $?
  fi
  decide_and_deploy; rc=$?
  return "$rc"
}

bash "$ROOT/scripts/bus-queue.sh" --reason "deploy queued: $name" >/dev/null 2>&1 || true
if [ "${OPENWOP_DEPLOY_VIA_HEAVY_SLOT:-0}" = 1 ]; then
  # The off switch: the pre-ADR-1232 path, through the heavy slot.
  export -f decide_and_deploy prio
  export dir ddir base_url name ROOT CFG
  bash "$ROOT/scripts/heavy.sh" --class train "heartbeat:deploy-slot:$name" -- bash -c decide_and_deploy > "$LOG" 2>&1
  rc=$?
else
  ( run_queued ) > "$LOG" 2>&1
  rc=$?
fi

if grep -q '^ALREADY_LIVE' "$LOG"; then
  say "$name: tip already live (or held) when its turn came — nothing deployed"
  exit 0
fi
if [ "$rc" -eq 75 ]; then   # gave up waiting: nothing ran, so nothing failed
  say "$name: gave up waiting for another deploy to the same target — not a deploy failure; the next heartbeat re-queues it"
  exit 0
fi
tip=$(sed -n 's/^deploying [^ ]* \([0-9a-f]*\) .*/\1/p' "$LOG" | head -1)
say "$name: deploy ${tip:-?} $([ "$rc" -eq 0 ] && echo VERIFIED || echo "FAILED (exit $rc)")"
if [ "$rc" -ne 0 ]; then
  printf '%s\t%s\t%s\t%s\n' "$name" "${tip:-?}" "$rc" "$(date -u +%FT%TZ)" >> "$REPORTS/deploy-failed.tsv"
  bash "$ROOT/scripts/bus-report-issue.sh" "$name" deploy "$LOG" --kind deploy-failed >/dev/null 2>&1 || true
else
  sed -i '' "/^$name	/d" "$REPORTS/deploy-failed.tsv" 2>/dev/null || true
fi
bash "$ROOT/scripts/bus-queue.sh" --reason "$name deploy $([ "$rc" -eq 0 ] && echo verified || echo failed)" >/dev/null 2>&1 || true
bash "$ROOT/scripts/prune-logs.sh" >/dev/null 2>&1 || true
exit "$rc"
