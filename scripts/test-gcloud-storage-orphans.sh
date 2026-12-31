#!/usr/bin/env bash
# Behaviour test: a `gcloud storage` call that times out (or is stopped) leaves
# no process behind, and no call runs a multiprocessing worker pool.
#
# WHY. MEASURED on MacBook-Pro-48, 2026-12-01: 147 `multiprocessing.spawn` /
# `resource_tracker` Python processes (~2.9 GB RSS), 98 orphaned to launchd, the
# oldest 19 days old. They were gcloud storage workers left behind when the
# release-bus callers killed gcloud on a timeout: the kill reached the parent
# only. See scripts/lib/gcloud-storage.mjs.
#
# A fake `gcloud` forks a "worker" that IGNORES SIGTERM (so only a group-wide
# SIGKILL removes it), then either hangs past the caller's timeout or exits at
# once. Every pid it starts is recorded, and each case asserts that none of them
# is alive afterwards. The fake also records the two CLOUDSDK_STORAGE_* values
# it was given.
#
# Red when (each sabotage-witnessed): release-bus.mjs spawns gcloud directly
# (main before this change: 6 red); the helper drops `detached: true`; the helper
# never escalates to SIGKILL; the helper stops setting the env; a caller under
# scripts/ shells to `gcloud storage` without the helper or the export.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/gcs-orphans.XXXXXX")"
PIDS="$TMP/pids"; ENVLOG="$TMP/env"; : > "$PIDS"; : > "$ENVLOG"
cleanup() { while read -r p; do [ -n "$p" ] && kill -9 "$p" 2>/dev/null; done < "$PIDS"; rm -rf "$TMP"; }
trap cleanup EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
has() { if grep -q -- "$2" <<< "$1"; then ok "$3"; else bad "$3 (no '$2' in: $(head -3 <<< "$1" | tr '\n' ' '))"; fi; }

BIN="$TMP/bin"; mkdir -p "$BIN"
cat > "$BIN/gcloud" <<'FAKE'
#!/bin/bash
# Fake gcloud: record the env, fork a TERM-ignoring worker, then hang or exit.
echo "${CLOUDSDK_STORAGE_PROCESS_COUNT:-unset} ${CLOUDSDK_STORAGE_THREAD_COUNT:-unset}" >> "$FAKE_ENV_LOG"
( trap '' TERM; exec sleep 300 ) </dev/null >/dev/null 2>&1 &
echo "$!" >> "$FAKE_PIDS"
echo "$$" >> "$FAKE_PIDS"
[ "${FAKE_MODE:-hang}" = exit ] && { echo 'gs://b/events/x.json'; exit 0; }
sleep "${FAKE_HANG_S:-20}"   # past every timeout under test, short enough that a broken helper reds instead of wedging
FAKE
chmod +x "$BIN/gcloud"
run() { PATH="$BIN:$PATH" FAKE_PIDS="$PIDS" FAKE_ENV_LOG="$ENVLOG" "$@"; }

# None of the recorded pids may still be alive (2 s for the kernel to reap).
no_survivors() {
  local label="$1" alive="" i p
  for i in 1 2 3 4 5 6 7 8 9 10; do
    alive=""
    while read -r p; do [ -n "$p" ] && kill -0 "$p" 2>/dev/null && alive="$alive $p"; done < "$PIDS"
    [ -z "$alive" ] && break
    perl -e 'select(undef,undef,undef,0.2)'
  done
  if [ -z "$alive" ] && [ -s "$PIDS" ]; then ok "$label: no gcloud process survives"
  elif [ ! -s "$PIDS" ]; then bad "$label: the fake gcloud never ran"
  else bad "$label: survivors:$alive ($(ps -o pid=,ppid=,command= -p "${alive# }" 2>/dev/null | head -1))"; fi
  while read -r p; do [ -n "$p" ] && kill -9 "$p" 2>/dev/null; done < "$PIDS"; : > "$PIDS"
}
env_was_sequential() {
  if [ -s "$ENVLOG" ] && ! grep -qv '^1 1$' "$ENVLOG"; then ok "$1: ran with process_count=1 thread_count=1"
  else bad "$1: env was '$(sort -u "$ENVLOG" | tr '\n' ';')', want '1 1'"; fi
  : > "$ENVLOG"
}

echo "▶ release-bus.mjs: a hung gcloud times out and takes its workers with it"
out="$(run env OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_TIMEOUT_MS=1500 node "$ROOT/scripts/lib/release-bus.mjs" status 2>&1)"
has "$out" "release-bus: unavailable (timed out)" "release-bus status: unavailable (timed out)"
no_survivors "release-bus status"
env_was_sequential "release-bus status"

echo "▶ gcloud-storage.mjs directly"
s=$(date +%s)
run node "$ROOT/scripts/lib/gcloud-storage.mjs" 1000 ls gs://b/ >/dev/null 2>"$TMP/err"; rc=$?
el=$(( $(date +%s) - s ))
[ "$rc" = 124 ] && ok "timeout exits 124" || bad "timeout exit $rc, want 124"
[ "$el" -le 5 ] && ok "bounded (${el}s)" || bad "took ${el}s"
no_survivors "helper timeout"
env_was_sequential "helper timeout"

out="$(run env FAKE_MODE=exit node "$ROOT/scripts/lib/gcloud-storage.mjs" 5000 ls gs://b/ 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "a normal exit keeps gcloud's status (0)" || bad "normal exit rc $rc"
has "$out" "gs://b/events/x.json" "a normal exit keeps gcloud's stdout"
no_survivors "helper normal exit (workers left by the leader are swept)"
: > "$ENVLOG"

# `env`, not the `run` function: `&` on a function forks a subshell, and $! must be node.
env PATH="$BIN:$PATH" FAKE_PIDS="$PIDS" FAKE_ENV_LOG="$ENVLOG" node "$ROOT/scripts/lib/gcloud-storage.mjs" 60000 ls gs://b/ >/dev/null 2>&1 &
hp=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [ "$(wc -l < "$PIDS")" -ge 2 ] && break; perl -e 'select(undef,undef,undef,0.2)'; done
kill -TERM "$hp" 2>/dev/null; wait "$hp"; rc=$?
[ "$rc" = 143 ] && ok "SIGTERM to the helper exits 143" || bad "SIGTERM rc $rc, want 143"
no_survivors "helper stopped by SIGTERM"
: > "$ENVLOG"

# The system tools without gcloud: a machine may have its own in /usr/bin (the remote gate VM does).
mkdir "$TMP/sys"; for f in /bin/* /usr/bin/*; do [ "${f##*/}" = gcloud ] || ln -sf "$f" "$TMP/sys/${f##*/}"; done
NODE="$(command -v node)"
out="$(PATH="$TMP/sys" "$NODE" "$ROOT/scripts/lib/gcloud-storage.mjs" 1000 ls gs://b/ 2>&1)"; rc=$?
[ "$rc" = 127 ] && ok "no gcloud on PATH exits 127" || bad "no gcloud rc $rc"
out="$(PATH="$TMP/sys" OPENWOP_RELEASE_BUS=on "$NODE" "$ROOT/scripts/lib/release-bus.mjs" status 2>&1)"
has "$out" "release-bus: unavailable (no gcloud)" "release-bus: no gcloud still reads as unavailable (no gcloud)"

echo "▶ shell callers"
CFGD="$TMP/cfg"; mkdir -p "$CFGD"
s=$(date +%s)
run env OPENWOP_CFG_DIR="$CFGD" OPENWOP_BUS_INBOX_TIMEOUT_MS=1000 bash "$ROOT/scripts/bus-inbox.sh" >/dev/null 2>&1
el=$(( $(date +%s) - s ))
[ "$el" -le 10 ] && ok "bus-inbox.sh is bounded by its timeout (${el}s)" || bad "bus-inbox.sh took ${el}s"
no_survivors "bus-inbox.sh"
env_was_sequential "bus-inbox.sh"

out="$(run env OPENWOP_CUT_LOCK_TIMEOUT_MS=1000 bash -c ". '$ROOT/scripts/lib/cut-lock.sh'; cut_lock_state gs://b/.cut-lock.json --project p")"
has "$out" "^unreadable" "cut_lock_state: a hung read is unreadable (refused), not absent"
no_survivors "cut_lock_state"
env_was_sequential "cut_lock_state"

echo "▶ every gcloud storage call under scripts/ is covered"
# A caller either goes through gcloud-storage.mjs or exports the two values.
uncovered=""
while IFS= read -r f; do
  grep -q 'export CLOUDSDK_STORAGE_PROCESS_COUNT=1 CLOUDSDK_STORAGE_THREAD_COUNT=1' "$f" || uncovered="$uncovered ${f#"$ROOT"/}"
done < <(grep -rlE '^[^#]*gcloud storage (ls|cat|cp|rm|mv|objects|rsync|du|hash|buckets)' "$ROOT/scripts" \
          --include='*.sh' --include='*.mjs' --include='*.js' --include='*.py' 2>/dev/null \
          | grep -vE '/scripts/(test-|vendor/)' | sort)
# JS/Python spawning gcloud with a 'storage' argument, outside the helper.
while IFS= read -r f; do uncovered="$uncovered ${f#"$ROOT"/}"; done < <(
  grep -rlE "(spawn|exec)[A-Za-z]*\(['\"]gcloud['\"], *\[['\"]storage['\"]|\['gcloud', *'storage'" "$ROOT/scripts" \
    --include='*.mjs' --include='*.js' --include='*.py' 2>/dev/null | grep -vE '/scripts/(test-|vendor/)|gcloud-storage\.mjs$')
[ -z "$uncovered" ] && ok "no bare gcloud storage caller" || bad "bare gcloud storage callers:$uncovered"

echo
echo "gcloud-storage orphans: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
