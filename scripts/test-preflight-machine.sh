#!/usr/bin/env bash
# Behaviour test: scripts/preflight-machine.sh fails fast, names the fix, and passes a fit machine.
#
# MEASURED 2026-12-03: an unaccepted Xcode licence reddened every gate on one Mac
# (33 self-tests) and an expired gcloud token silenced another's release bus; both
# were found hours into a slot wait. Every check is driven here with stub binaries
# (git, gcloud, node, sysctl, docker) on a PATH that holds nothing else of ours, so
# the real machine is never read and no network is touched (ADR 1230 D2).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PM="$ROOT/scripts/preflight-machine.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/preflight-machine.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }

mkdir -p "$TMP/bin" "$TMP/repo/scripts/lib"
echo 22 > "$TMP/repo/.nvmrc"
stub() { printf '#!/bin/bash\n%s\n' "$2" > "$TMP/bin/$1"; chmod +x "$TMP/bin/$1"; }
# A fit machine: every stub answers as a healthy Mac would.
fit() {
  stub git 'echo "git version 2.54.0 (Apple Git-157)"'
  stub gcloud 'case "$*" in *print-access-token*) echo ya29.token ;; *get-value*) echo sa@example.iam ;; esac; exit 0'
  stub node 'echo v22.13.1'
  stub sysctl 'case "$2" in kern.memorystatus_vm_pressure_level) echo 1 ;; vm.swapusage) echo "total = 4096.00M  used = 1024.00M  free = 3072.00M" ;; esac'
  stub docker 'exit 0'
  rm -f "$TMP/repo/scripts/lib/pinned-lane.sh"
}
run() {  # run [VAR=val …] -- <preflight args>; output in $TMP/out, exit in $RC
  local envs=()
  while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
  env -i HOME="$TMP" PATH="$TMP/bin:/usr/bin:/bin" OPENWOP_PM_GIT="$TMP/bin/git" OPENWOP_PM_SYSCTL="$TMP/bin/sysctl" \
    OPENWOP_PM_UNAME=Darwin OPENWOP_PM_TIMEOUT_S=10 ${envs[@]+"${envs[@]}"} bash "$PM" --repo "$TMP/repo" "$@" > "$TMP/out" 2>&1
  RC=$?
}
has() { grep -qF -- "$1" "$TMP/out"; }

echo "preflight-machine: a machine that cannot gate fails in seconds and says how to fix it"

fit; run -- --for drain
[ "$RC" = 0 ] && has "preflight-machine: fit" && ok "fit machine → exit 0" || bad "fit machine → exit 0 (rc $RC): $(cat "$TMP/out")"

# xcode
fit; stub git 'echo "You have not agreed to the Xcode license agreements. Please run '"'"'sudo xcodebuild -license'"'"' from within a Terminal window to review and agree to the Xcode and Apple SDKs license." >&2; exit 69'
run -- --for drain
[ "$RC" = 1 ] && has "✗ xcode:" && has "sudo xcodebuild -license accept" && has "FAILED xcode" \
  && ok "unaccepted Xcode licence → fails, names 'sudo xcodebuild -license accept'" || bad "xcode licence (rc $RC): $(cat "$TMP/out")"
fit; stub git 'exit 1'
run -- --for train
[ "$RC" = 1 ] && has "✗ xcode:" && ok "git that cannot run → fails" || bad "git exit 1 → fails (rc $RC)"

# gcloud
fit; stub gcloud 'echo "ERROR: (gcloud.auth.print-access-token) Reauthentication failed. cannot prompt during non-interactive execution." >&2; exit 1'
run -- --for drain
[ "$RC" = 1 ] && has "✗ gcloud:" && has "gcloud auth login" && ok "expired gcloud auth → fails for a drain, names 'gcloud auth login'" || bad "gcloud expired, drain (rc $RC): $(cat "$TMP/out")"
run -- --for deploy
[ "$RC" = 1 ] && has "✗ gcloud:" && ok "expired gcloud auth → fails for a deploy" || bad "gcloud expired, deploy (rc $RC)"
run -- --for train
[ "$RC" = 0 ] && has "! gcloud:" && ok "expired gcloud auth → advisory for a train (it needs no gcloud)" || bad "gcloud expired, train advisory (rc $RC): $(cat "$TMP/out")"
# Only this case needs a short bound. Every other stub answers at once, but at
# load 22 a stub `git --version` overran 2 s and reddened train T10's re-gate
# (2026-12-14), passing 3/3 alone. So the default bound is 10 s, and this case
# pins 2 s to prove a hang is cut off.
fit; stub gcloud 'sleep 30'
start=$(date +%s); run OPENWOP_PM_TIMEOUT_S=2 -- --for drain; took=$(( $(date +%s) - start ))
[ "$RC" = 1 ] && has "hung" && [ "$took" -lt 15 ] && ok "a hanging token refresh → fails within the bound (${took}s)" || bad "gcloud hang (rc $RC, ${took}s): $(cat "$TMP/out")"
# A machine may have its own gcloud in /usr/bin (the remote gate VM does), so this case gets the
# system tools without it.
mkdir "$TMP/sys"; for f in /bin/* /usr/bin/*; do [ "${f##*/}" = gcloud ] || ln -sf "$f" "$TMP/sys/${f##*/}"; done
fit; rm -f "$TMP/bin/gcloud"
run PATH="$TMP/bin:$TMP/sys" -- --for drain
[ "$RC" = 1 ] && has "not on PATH" && ok "no gcloud at all → fails for a drain" || bad "no gcloud (rc $RC)"

# node
fit; stub node 'echo v23.11.0'
run -- --for train
[ "$RC" = 1 ] && has "✗ node:" && has "v23.11.0" && has "pins v22" && ok "Homebrew node 23 first on PATH → fails, says which and what .nvmrc pins" || bad "node 23 (rc $RC): $(cat "$TMP/out")"
fit; rm -f "$TMP/bin/node"
run -- --for train
[ "$RC" = 1 ] && has "no node on PATH" && ok "no node → fails" || bad "no node (rc $RC)"

# memory — heavy.sh's rule: level 1/2 fine, 4 not; no level → the swap floor
fit; stub sysctl 'case "$2" in kern.memorystatus_vm_pressure_level) echo 4 ;; vm.swapusage) echo "free = 9000.00M" ;; esac'
run -- --for drain
[ "$RC" = 1 ] && has "✗ memory:" && has "CRITICAL" && ok "critical memory pressure → fails" || bad "pressure 4 (rc $RC)"
fit; stub sysctl 'case "$2" in kern.memorystatus_vm_pressure_level) echo 2 ;; vm.swapusage) echo "free = 10.00M" ;; esac'
run -- --for drain
[ "$RC" = 0 ] && ok "warn pressure + low swap → fit (heavy.sh runs at warn too; free swap is not pressure on macOS)" || bad "pressure 2 (rc $RC): $(cat "$TMP/out")"
fit; stub sysctl 'case "$2" in kern.memorystatus_vm_pressure_level) exit 1 ;; vm.swapusage) echo "total = 2048.00M  used = 1500.00M  free = 548.00M" ;; esac'
run -- --for drain
[ "$RC" = 1 ] && has "free swap 548 MB < 1024 MB" && ok "no pressure level + 548 MB free swap → fails on the 1024 MB floor" || bad "swap floor (rc $RC): $(cat "$TMP/out")"
run OPENWOP_HEAVY_MIN_SWAP_MB=500 -- --for drain
[ "$RC" = 0 ] && ok "…and honours heavy.sh's OPENWOP_HEAVY_MIN_SWAP_MB" || bad "swap floor knob (rc $RC)"

# docker — only when the pinned visual lane will run on this tree
fit; stub docker 'exit 1'
run -- --for train
[ "$RC" = 0 ] && ok "no pinned lane in the tree → Docker not required" || bad "no pinned lane (rc $RC)"
touch "$TMP/repo/scripts/lib/pinned-lane.sh"
run -- --for train
[ "$RC" = 1 ] && has "✗ docker:" && has "Docker Desktop" && ok "pinned lane on + daemon down → fails, names Docker Desktop" || bad "docker down (rc $RC): $(cat "$TMP/out")"
run OPENWOP_CI_E2E_VISUAL=0 -- --for train
[ "$RC" = 0 ] && ok "OPENWOP_CI_E2E_VISUAL=0 → Docker not required" || bad "visual off (rc $RC)"
run OPENWOP_CI_E2E=0 -- --for drain
[ "$RC" = 0 ] && ok "OPENWOP_CI_E2E=0 → Docker not required" || bad "e2e off (rc $RC)"
run OPENWOP_E2E_PINNED_WS=ws://127.0.0.1:9/ -- --for train
[ "$RC" = 0 ] && ok "an explicit pinned browser endpoint → Docker not required" || bad "pinned ws (rc $RC)"
run -- --for deploy
[ "$RC" = 0 ] && ok "a deploy never needs Docker" || bad "deploy docker (rc $RC)"
stub docker 'exit 0'
run -- --for train
[ "$RC" = 0 ] && ok "pinned lane on + daemon up → fit" || bad "docker up (rc $RC)"

# several at once, selection, the off switch
fit; stub git 'echo "Xcode license" >&2; exit 69'; stub node 'echo v23.0.0'
run -- --for drain
[ "$RC" = 1 ] && has "FAILED xcode node" && ok "two failures → both named on the last line" || bad "two failures (rc $RC): $(tail -1 "$TMP/out")"
run -- --for drain --skip xcode,node
[ "$RC" = 0 ] && ok "--skip leaves them out" || bad "--skip (rc $RC)"
run -- --for drain --only node
[ "$RC" = 1 ] && has "FAILED node" && ! has "xcode" && ok "--only runs just that check" || bad "--only (rc $RC): $(cat "$TMP/out")"
run OPENWOP_PREFLIGHT_MACHINE=off -- --for drain
[ "$RC" = 0 ] && has "SKIPPED" && ok "OPENWOP_PREFLIGHT_MACHINE=off → skipped, and says so" || bad "off switch (rc $RC)"
run -- --for nightly
[ "$RC" = 2 ] && ok "an unknown --for → usage error" || bad "usage (rc $RC)"

echo
if [ "$fail" -eq 0 ]; then echo "preflight-machine: ${pass}/${pass} passed"; else echo "preflight-machine: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
