#!/usr/bin/env bash
# factory-switch.sh — the user's OFF SWITCH for their own release automation (ADR 1169 F7).
#
#   scripts/factory-switch.sh status                    # exit 0 running, 3 paused (who, when, why printed)
#   scripts/factory-switch.sh pause [--reason "<why>"]  # stop new automated merges and deploys
#   scripts/factory-switch.sh resume                    # let them run again
#   scripts/factory-switch.sh check [<what>]            # for scripts: silent + exit 0 when running;
#                                                       # exit 3 with a clear message when paused
#
# WHAT IT IS. The lights-out factory (ADR 1169) merges and deploys on its own:
# `batch.sh auto` integrates ready PRs, `batch.sh close` lands a batch, and
# `deploy.sh` ships. This switch stops all three AT THEIR NEXT STEP on this
# clone. A run already gating is not killed; it is refused the next time it
# starts. The state is one file, <git-common-dir>/factory/paused, shared by
# every worktree of this clone, and each pause or resume is also announced on the
# release bus as a note (`re: "factory paused"` / `"factory resumed"`), so the
# other machines and sessions can see it.
#
# WHAT IT IS NOT. It is not a freeze, a hold or a lock on anyone else (AGENTS.md,
# #4762: never freeze main). It changes nothing on GitHub, holds no merge by a
# person or another session, and does not stop `merge-train.sh`, which a
# session runs by hand. It is the user's own control over the user's own
# automation, on the machine that runs it. Only the user decides to pause or
# resume; an agent may run it only when the user asks.
#
# The bus note is advisory and fail-open (an unreachable bus never fails the
# switch). OPENWOP_FACTORY_BUS_CMD overrides the bus command (tests use a stub).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMON="$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)"
DIR="${OPENWOP_FACTORY_DIR:-$COMMON/factory}"
FLAG="$DIR/paused"

usage() { sed -n '4,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
CMD="${1:-status}"; [ $# -gt 0 ] && shift
REASON=""; WHAT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --reason) REASON="${2:-}"; shift 2 ;;
    --reason=*) REASON="${1#--reason=}"; shift ;;
    -h|--help) usage ;;
    *) WHAT="$1"; shift ;;
  esac
done

who() { printf '%s@%s' "${NOTE_FROM:-${USER:-user}}" "$(hostname -s 2>/dev/null || hostname)"; }
repo_name() { basename "$(dirname "$COMMON")"; }

bus_note() { # bus_note <re> <text> — advisory: never fails the switch
  if [ -n "${OPENWOP_FACTORY_BUS_CMD:-}" ]; then
    $OPENWOP_FACTORY_BUS_CMD note --to '*' --re "$1" -- "$2" >&2 2>&1 || true
  elif [ "${OPENWOP_RELEASE_BUS:-on}" != off ] && command -v node >/dev/null 2>&1; then
    node "$ROOT/scripts/lib/release-bus.mjs" note --to '*' --re "$1" -- "$2" >&2 2>&1 || true
  fi
  return 0
}

describe() { sed -nE 's/^(by|at|reason)=/\1: /p' "$FLAG" 2>/dev/null | paste -sd';' - | sed 's/;/; /g'; }

case "$CMD" in
  status)
    if [ -f "$FLAG" ]; then echo "factory: PAUSED ($(describe))"; exit 3; fi
    echo "factory: running"; exit 0 ;;
  check)
    [ -f "$FLAG" ] || exit 0
    {
      echo "factory: PAUSED by the user's off switch ($(describe))."
      echo "         ${WHAT:-This automated step} will not run while it is paused (ADR 1169 F7)."
      echo "next: wait for the user to resume it (scripts/factory-switch.sh resume). Do not resume it yourself."
    } >&2
    exit 3 ;;
  pause)
    mkdir -p "$DIR"
    if [ -f "$FLAG" ]; then echo "factory: already paused ($(describe))"; exit 0; fi
    printf 'by=%s\nat=%s\nreason=%s\n' "$(who)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${REASON:-none given}" > "$FLAG"
    bus_note "factory paused" "$(repo_name): the user paused the release automation (batch.sh auto/close, deploy.sh) on $(hostname -s 2>/dev/null || hostname). Reason: ${REASON:-none given}. Not a freeze: hand merges and other machines are unaffected."
    echo "factory: PAUSED. batch.sh auto, batch.sh close and deploy.sh refuse until: scripts/factory-switch.sh resume" ;;
  resume)
    if [ ! -f "$FLAG" ]; then echo "factory: already running"; exit 0; fi
    rm -f "$FLAG"
    bus_note "factory resumed" "$(repo_name): the user resumed the release automation on $(hostname -s 2>/dev/null || hostname)."
    echo "factory: running again" ;;
  *) usage ;;
esac
