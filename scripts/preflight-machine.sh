#!/usr/bin/env bash
# Is THIS MACHINE fit to gate, train or deploy? Asked before anything is queued (ADR 1230 D2).
#
# MEASURED 2026-12-03: after a reboot the Xcode licence was not accepted, so
# /usr/bin/git refused to run and every gate on the machine reddened 33 self-tests,
# hours into a slot wait. The same week an expired gcloud token silenced a machine's
# release bus (its ready lines were relayed by hand) and broke its deploys. Both are
# facts about the machine, knowable in seconds, and neither is a PR's fault. So the
# drain asks this first, and a failure costs seconds and one bus note, not a gate.
#
# Usage: scripts/preflight-machine.sh [--repo DIR] [--for drain|train|deploy]
#                                     [--only a,b] [--skip a,b] [--quiet]
# Checks (each names the fix on failure):
#   xcode   (macOS) `/usr/bin/git --version` runs and does not mention a licence
#   gcloud  a non-interactive access-token refresh works. Required for drain and
#           deploy (the bus and the deploy both need it); advisory for a train.
#   node    `node` first on PATH is the major in <repo>/.nvmrc (not Homebrew's 23)
#   memory  the heavy slot's own rule (scripts/heavy.sh swap_ok): kernel pressure
#           level 1/2 is fine, 4 (critical) is not; with no level reported, free swap
#           must be >= OPENWOP_HEAVY_MIN_SWAP_MB (default 1024)
#   docker  the daemon answers, when the pinned visual e2e lane will run on this
#           tree (scripts/lib/pinned-lane.sh exists, OPENWOP_CI_E2E and
#           OPENWOP_CI_E2E_VISUAL are not 0, no OPENWOP_E2E_PINNED_WS). Not for deploy.
#
# Exit: 0 fit · 1 at least one check failed (one `✗ <check>: <problem> — fix: <action>`
#   line each, and a final `preflight-machine: FAILED <checks>` line) · 2 usage.
# OPENWOP_PREFLIGHT_MACHINE=off skips every check (prints that it did, exits 0).
# Test seams: OPENWOP_PM_GIT (default /usr/bin/git), OPENWOP_PM_SYSCTL,
#   OPENWOP_PM_UNAME, OPENWOP_PM_TIMEOUT_S (default 20, per check).
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FOR=train; ONLY=""; SKIP=""; QUIET=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:?--repo needs a dir}"; shift 2 ;;
    --for) FOR="${2:?--for needs drain|train|deploy}"; shift 2 ;;
    --only) ONLY="${2:?}"; shift 2 ;;
    --skip) SKIP="${2:?}"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "preflight-machine: unknown arg $1" >&2; exit 2 ;;
  esac
done
case "$FOR" in drain|train|deploy) ;; *) echo "preflight-machine: --for must be drain, train or deploy" >&2; exit 2 ;; esac

if [ "${OPENWOP_PREFLIGHT_MACHINE:-on}" = off ]; then
  echo "preflight-machine: SKIPPED (OPENWOP_PREFLIGHT_MACHINE=off)"; exit 0
fi

GIT_BIN="${OPENWOP_PM_GIT:-/usr/bin/git}"
UNAME="${OPENWOP_PM_UNAME:-$(uname -s)}"
TIMEOUT_S="${OPENWOP_PM_TIMEOUT_S:-20}"
SYSCTL="${OPENWOP_PM_SYSCTL:-$(command -v sysctl 2>/dev/null || true)}"
[ -z "$SYSCTL" ] && [ -x /usr/sbin/sysctl ] && SYSCTL=/usr/sbin/sysctl
MIN_SWAP_MB="${OPENWOP_HEAVY_MIN_SWAP_MB:-1024}"

FAILED=(); WARNED=()
pass() { [ "$QUIET" = 1 ] || printf '  ✓ %s: %s\n' "$1" "$2"; }
fail() { printf '  ✗ %s: %s — fix: %s\n' "$1" "$2" "$3"; FAILED+=("$1"); }
warn() { printf '  ! %s: %s — fix: %s (advisory for --for %s)\n' "$1" "$2" "$3" "$FOR"; WARNED+=("$1"); }
wanted() {
  if [ -n "$ONLY" ]; then case ",$ONLY," in *",$1,"*) ;; *) return 1 ;; esac; fi
  case ",$SKIP," in *",$1,"*) return 1 ;; esac
  return 0
}
# bounded <secs> <cmd…> — macOS ships no `timeout`; perl is everywhere. The command
# runs in its own process group and the WHOLE group is killed at the bound (exit
# 142): killing only the child leaves its children holding the output pipe open, and
# `$(…)` then waits for them (measured: a 2 s bound took 30 s).
bounded() {
  perl -e '$t = shift; $p = fork; die "fork: $!" unless defined $p;
    if (!$p) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{ALRM} = sub { kill "KILL", -$p; waitpid($p, 0); exit 142 }; alarm $t;
    waitpid($p, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@"
}

[ "$QUIET" = 1 ] || echo "preflight-machine: is $(hostname -s 2>/dev/null || hostname) fit to $FOR? ($REPO)"

# ── xcode: an unaccepted licence makes /usr/bin/git refuse to run ────────────
if wanted xcode; then
  if [ "$UNAME" != Darwin ] && [ -z "${OPENWOP_PM_GIT:-}" ]; then
    pass xcode "not macOS"
  else
    out="$(bounded "$TIMEOUT_S" "$GIT_BIN" --version 2>&1)"; rc=$?
    # A herestring, never `printf | grep -q`: under pipefail grep's early exit can
    # EPIPE printf and read a TRUE match as FALSE (the bd42bced10 ratchet).
    if grep -qiE 'licen[cs]e' <<<"$out"; then
      fail xcode "$GIT_BIN refuses to run until the Xcode licence is accepted (\"$(printf '%s' "$out" | head -1 | cut -c1-120)\")" \
        "the user runs: sudo xcodebuild -license accept"
    elif [ "$rc" -ne 0 ]; then
      fail xcode "$GIT_BIN --version exited $rc (\"$(printf '%s' "$out" | head -1 | cut -c1-120)\")" \
        "run '$GIT_BIN --version' by hand; reinstall the Command Line Tools (xcode-select --install) if it is missing"
    else
      pass xcode "$out"
    fi
  fi
fi

# ── gcloud: a token refresh must work without a prompt ───────────────────────
if wanted gcloud; then
  report=fail; [ "$FOR" = train ] && report=warn
  if ! command -v gcloud >/dev/null 2>&1; then
    $report gcloud "gcloud is not on PATH (the release bus and deploys shell to it)" "install the Google Cloud SDK, or put it on PATH"
  else
    out="$(CLOUDSDK_CORE_DISABLE_PROMPTS=1 bounded "$TIMEOUT_S" gcloud auth print-access-token --quiet 2>&1 >/dev/null)"; rc=$?
    if [ "$rc" -eq 0 ]; then
      pass gcloud "token refresh works ($(bounded 5 gcloud config get-value account 2>/dev/null | head -1))"
    elif [ "$rc" -eq 142 ]; then
      $report gcloud "token refresh hung for ${TIMEOUT_S}s" "check the network, then: gcloud auth login (the user, interactively)"
    else
      $report gcloud "token refresh failed (\"$(printf '%s' "$out" | grep -v '^$' | head -1 | cut -c1-140)\")" \
        "the user runs: gcloud auth login (and gcloud auth application-default login if deploys use ADC)"
    fi
  fi
fi

# ── node: the major .nvmrc names must be first on PATH ───────────────────────
if wanted node; then
  want="$(tr -d ' v\n\r' < "$REPO/.nvmrc" 2>/dev/null | cut -d. -f1)"; want="${want:-22}"
  nbin="$(command -v node 2>/dev/null || true)"
  nvm_hint="$(ls -d "$HOME/.nvm/versions/node/v${want}."*/bin 2>/dev/null | tail -1)"
  fixn="put ${nvm_hint:-the nvm v$want bin dir} first on PATH (export PATH=${nvm_hint:-\$HOME/.nvm/versions/node/v$want.x/bin}:\$PATH)"
  if [ -z "$nbin" ]; then
    fail node "no node on PATH" "$fixn"
  else
    got="$(bounded "$TIMEOUT_S" "$nbin" --version 2>/dev/null | tr -d 'v\n' )"
    if [ "${got%%.*}" = "$want" ]; then
      pass node "v$got at $nbin"
    else
      fail node "node first on PATH is v${got:-?} at $nbin; this repo pins v$want (.nvmrc) — another major changes gzip bytes and native modules" "$fixn"
    fi
  fi
fi

# ── memory: the heavy slot's rule, so a job is not queued into a wait ────────
# Mirrors scripts/heavy.sh swap_ok (same env knobs): a free slot on a machine at
# critical pressure is not free.
if wanted memory; then
  level="${OPENWOP_HEAVY_PRESSURE_LEVEL:-}"
  [ -z "$level" ] && [ -n "$SYSCTL" ] && level="$("$SYSCTL" -n kern.memorystatus_vm_pressure_level 2>/dev/null || true)"
  case "$level" in
    1|2) pass memory "kernel memory pressure level $level (1 normal, 2 warn)" ;;
    4) fail memory "kernel memory pressure is CRITICAL (level 4)" "quit memory-heavy apps or stop another job, then retry (heavy.sh would only wait)" ;;
    *)
      free=""
      if [ -n "$SYSCTL" ] && "$SYSCTL" -n vm.swapusage >/dev/null 2>&1; then
        free="$("$SYSCTL" -n vm.swapusage | sed -n 's/.*free = \([0-9.][0-9.]*\)M.*/\1/p' | cut -d. -f1)"
      elif [ -r /proc/meminfo ] && [ "$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)" != 0 ]; then
        free="$(( $(awk '/^SwapFree:/ {print $2}' /proc/meminfo) / 1024 ))"
      fi
      case "$free" in
        ''|*[!0-9]*) pass memory "no pressure level and no swap reading (heavy.sh runs in this case too)" ;;
        *) if [ "$free" -ge "$MIN_SWAP_MB" ]; then pass memory "free swap ${free} MB >= ${MIN_SWAP_MB} MB"
           else fail memory "free swap ${free} MB < ${MIN_SWAP_MB} MB and no normal pressure level" "free memory (quit apps, stop a job) or lower OPENWOP_HEAVY_MIN_SWAP_MB"; fi ;;
      esac ;;
  esac
fi

# ── docker: only when the pinned visual e2e lane will run on this tree ───────
if wanted docker; then
  if [ "$FOR" = deploy ]; then
    pass docker "not needed to deploy"
  elif [ ! -f "$REPO/scripts/lib/pinned-lane.sh" ]; then
    pass docker "this tree has no pinned visual lane"
  elif [ "${OPENWOP_CI_E2E:-}" = 0 ] || [ "${OPENWOP_CI_E2E_VISUAL:-}" = 0 ]; then
    pass docker "pinned visual lane off (OPENWOP_CI_E2E or OPENWOP_CI_E2E_VISUAL is 0)"
  elif [ -n "${OPENWOP_E2E_PINNED_WS:-}" ]; then
    pass docker "pinned browser given by OPENWOP_E2E_PINNED_WS"
  elif ! command -v docker >/dev/null 2>&1; then
    fail docker "the pinned visual e2e lane is on and Docker is not installed" "install Docker Desktop, or gate with OPENWOP_CI_E2E_VISUAL=0 on purpose"
  elif ! bounded "$TIMEOUT_S" docker info >/dev/null 2>&1; then
    fail docker "the pinned visual e2e lane is on and the Docker daemon is not answering" "start Docker Desktop (open -a Docker), or gate with OPENWOP_CI_E2E_VISUAL=0 on purpose"
  else
    pass docker "daemon answers"
  fi
fi

if [ "${#FAILED[@]}" -gt 0 ]; then
  echo "preflight-machine: FAILED ${FAILED[*]}"
  exit 1
fi
[ "$QUIET" = 1 ] || echo "preflight-machine: fit${WARNED[*]:+ (advisory: ${WARNED[*]})}"
exit 0
