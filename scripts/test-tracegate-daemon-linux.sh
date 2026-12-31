#!/usr/bin/env bash
# test-tracegate-daemon-linux.sh — `tracegate-daemon.sh install|uninstall|status` on
# Linux and WSL2 (ADR 1237, the remote prover; a prover can be a Windows PC in WSL2).
# Runs on any OS: systemctl, loginctl and crontab are fakes that log their arguments,
# and the daemon is told it is on Linux (OPENWOP_DAEMON_OS). Nothing is installed.
# When systemd-analyze exists (Linux), the generated units are also verified by it;
# elsewhere that one row reports a skip.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-daemon-linux.XXXXXX")"
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
check() { if [ "$2" = 0 ]; then echo "  ✓ $1"; pass=$((pass+1)); else echo "  ✗ $1${3:+ — $3}"; fail=$((fail+1)); fi; }

mkdir -p "$T/bin" "$T/tools"
# systemd-analyze --user needs a runtime directory. A session without a login (the remote gate
# VM's) has none, and every install case would fail there on the machine, not on the units.
if [ ! -d "${XDG_RUNTIME_DIR:-/nonexistent}" ]; then mkdir -m 700 "$T/runtime"; export XDG_RUNTIME_DIR="$T/runtime"; fi
cat > "$T/bin/systemctl" <<'F'
#!/bin/bash
echo "systemctl $*" >> "$FAKE_LOG"
case "$*" in
  "--user show-environment") [ "${FAKE_NO_USER_MANAGER:-}" = 1 ] && exit 1; exit 0 ;;
  "--user is-enabled dev.openwop.tracegate.timer") [ -f "$FAKE_STATE/enabled" ] && exit 0; exit 1 ;;
  "--user enable --now dev.openwop.tracegate.timer") touch "$FAKE_STATE/enabled" ;;
  "--user disable --now dev.openwop.tracegate.timer") rm -f "$FAKE_STATE/enabled" ;;
esac
exit 0
F
cat > "$T/bin/loginctl" <<'F'
#!/bin/bash
echo "loginctl $*" >> "$FAKE_LOG"; echo "${FAKE_LINGER:-no}"
F
cat > "$T/bin/crontab" <<'F'
#!/bin/bash
echo "crontab $*" >> "$FAKE_LOG"
if [ "$1" = -l ]; then [ -f "$FAKE_STATE/crontab" ] && cat "$FAKE_STATE/crontab" || exit 1; else cat > "$FAKE_STATE/crontab.new" && mv "$FAKE_STATE/crontab.new" "$FAKE_STATE/crontab"; fi
F
chmod 755 "$T/bin/"*

# run <name> <daemon-command…> — env FAKE_* and OPENWOP_DAEMON_* from the caller.
run() {
  local name="$1"; shift
  mkdir -p "$T/$name/state"; : > "$T/$name/log"
  ( export HOME="$T/h o%me" PATH="$PATH:/opt/a b" OPENWOP_DAEMON_SOURCE_ONLY=1 \
      OPENWOP_TRACEGATE_LEDGER="$T/$name/led%ger" OPENWOP_TRACEGATE_TOOLS="$T/tools" \
      OPENWOP_DAEMON_OS=Linux OPENWOP_DAEMON_SYSTEMCTL="$T/bin/systemctl" OPENWOP_DAEMON_LOGINCTL="$T/bin/loginctl" \
      OPENWOP_DAEMON_CRONTAB="$T/bin/crontab" OPENWOP_DAEMON_SYSTEMD_DIR="$T/$name/units" \
      OPENWOP_DAEMON_PID1_COMM="${PID1:-systemd}" FAKE_LOG="$T/$name/log" FAKE_STATE="${STATE:-$T/$name/state}"
    . "$ROOT/scripts/tracegate-daemon.sh"
    fetch_origin() { :; }          # no network in a test
    set +e
    "$@" )
}
U="dev.openwop.tracegate"

# 1. systemd: units, wrapper, enable, linger note.
out="$(run a install_agent --env OPENWOP_DAEMON_ROLE=prover 2>&1)"; rc=$?
[ $rc = 0 ] && [ -f "$T/a/units/$U.service" ] && [ -f "$T/a/units/$U.timer" ]; check "systemd: install writes the service and the timer" $? "rc=$rc $out"
grep -qx "systemctl --user enable --now $U.timer" "$T/a/log" && grep -qx "systemctl --user daemon-reload" "$T/a/log"
check "systemd: install reloads and enables the timer (--user, --now)" $? "$(cat "$T/a/log")"
[ "$(grep -c '^ExecStart=' "$T/a/units/$U.service")" = 1 ] && grep -qx 'OnUnitActiveSec=20min' "$T/a/units/$U.timer" && grep -qx "Unit=$U.service" "$T/a/units/$U.timer" && grep -qx 'WantedBy=timers.target' "$T/a/units/$U.timer"
check "systemd: one ExecStart; the timer fires every 20 min, names the service, installs into timers.target" $?
grep -q 'lingering is off' <<< "$out" && grep -q 'enable-linger' <<< "$out"; check "systemd: lingering off → the note says how to keep it running" $? "$out"
out2="$(FAKE_LINGER=yes run a2 install_agent 2>&1)"; ! grep -q 'lingering' <<< "$out2"; check "systemd: lingering on → no note" $?
# The ExecStart path survives systemd's quoting (a space and a % in it).
exe="$(sed -n 's/^ExecStart=//p' "$T/a/units/$U.service")"
[ "$exe" = "/bin/bash \"$T/a/led%%ger/daemon-tick.sh\"" ]; check "systemd: ExecStart quotes the wrapper path and doubles its % (a systemd specifier)" $? "$exe"

# 2. The wrapper: environment and the tick, through bash's own quoting.
W="$T/a/led%ger/daemon-tick.sh"
EXP="$(grep '^export' "$W")"
( unset PATH HOME OPENWOP_DAEMON_ROLE; eval "$EXP"; [ "$HOME" = "$T/h o%me" ] && [[ "$PATH" == *"/opt/a b" ]] && [ "$OPENWOP_DAEMON_ROLE" = prover ] )
check "wrapper: PATH, HOME and each --env round-trip (spaces, %)" $?
eval "set -- $(tail -1 "$W" | sed 's/^exec //')"   # → /bin/bash -c <the tick command>
grep -q '^exec >>' "$W" && [ "$2" = -c ] && [[ "$3" == *"cd '$T/tools'"*"OPENWOP_TRACEGATE_STDOUT_IS_LOG=1 exec /bin/bash '$T/tools/scripts/tracegate-daemon.sh' tick" ]]
check "wrapper: output goes to the log, then runs the tools checkout's tick" $?
bash -n "$W"; check "wrapper: valid bash" $?

# 3. systemd-analyze verify, where it exists.
if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze --user verify "$T/a/units/$U.service" "$T/a/units/$U.timer" >/dev/null 2>&1; check "systemd-analyze --user verify passes" $?
else echo "  - systemd-analyze verify: SKIPPED (not on this machine; it runs on Linux)"; fi

# 4. status / uninstall parity.
STATE="$T/a/state" run a status_linux | grep -q "installed (systemd"; check "systemd: status says installed" $?
STATE="$T/a/state" run a uninstall_agent >/dev/null 2>&1
[ ! -f "$T/a/units/$U.service" ] && [ ! -f "$T/a/units/$U.timer" ] && [ ! -f "$W" ] && grep -qx "systemctl --user disable --now $U.timer" "$T/a/log"
check "systemd: uninstall disables the timer and removes units and wrapper" $?
STATE="$T/a/state" run a status_linux | grep -q "not installed"; check "systemd: status after uninstall says not installed" $?

# 5. No systemd as PID 1 (WSL2 without systemd=true): refuse, with the wsl.conf hint.
out="$(PID1=init run b install_agent 2>&1)"; rc=$?
[ $rc = 2 ] && grep -q 'systemd=true' <<< "$out" && grep -q 'wsl.conf' <<< "$out" && [ ! -e "$T/b/units" ] && [ ! -f "$T/b/state/crontab" ]
check "no systemd as PID 1: refuses (exit 2), names /etc/wsl.conf systemd=true, installs nothing" $? "rc=$rc $out"

# 6. systemd PID 1 but no user manager: the crontab line instead.
out="$(FAKE_NO_USER_MANAGER=1 run c install_agent 2>&1)"; rc=$?
line="$(cat "$T/c/state/crontab" 2>/dev/null)"
[ $rc = 0 ] && [ ! -e "$T/c/units" ] && grep -qE "^\*/20 \* \* \* \* nice -n 10 /bin/bash .*daemon-tick\.sh # $U$" <<< "$line"
check "no systemd --user manager: falls back to one crontab line every 20 min" $? "rc=$rc $out | $line"
grep -q 'led\\%ger' <<< "$line"; check "crontab: a % in the path is escaped (cron reads % as a newline)" $? "$line"
echo "0 3 * * * other job" >> "$T/c/state/crontab"
FAKE_NO_USER_MANAGER=1 STATE="$T/c/state" run c install_agent >/dev/null 2>&1
[ "$(grep -c "# $U$" "$T/c/state/crontab")" = 1 ] && grep -q 'other job' "$T/c/state/crontab"; check "crontab: reinstall keeps ONE line and other jobs" $? "$(cat "$T/c/state/crontab")"
FAKE_NO_USER_MANAGER=1 STATE="$T/c/state" run c status_linux | grep -q "installed (crontab"; check "crontab: status says installed" $?
FAKE_NO_USER_MANAGER=1 STATE="$T/c/state" run c uninstall_agent >/dev/null 2>&1
! grep -q "# $U$" "$T/c/state/crontab" && grep -q 'other job' "$T/c/state/crontab"; check "crontab: uninstall removes only its line" $? "$(cat "$T/c/state/crontab")"

# 7. OPENWOP_DAEMON_INIT=cron forces cron even without systemd (cron started by hand).
OPENWOP_DAEMON_INIT=cron PID1=init run d install_agent >/dev/null 2>&1; [ -f "$T/d/state/crontab" ]; check "OPENWOP_DAEMON_INIT=cron installs a crontab line without systemd" $?

# 8. Other systems refuse; macOS keeps the LaunchAgent path.
( export OPENWOP_DAEMON_SOURCE_ONLY=1 OPENWOP_TRACEGATE_LEDGER="$T/e/ledger" OPENWOP_DAEMON_OS=FreeBSD; . "$ROOT/scripts/tracegate-daemon.sh"; fetch_origin() { :; }; install_agent ) >/dev/null 2>&1; [ $? = 2 ]
check "an unknown OS refuses (exit 2)" $?
grep -qE '^[[:space:]]*Darwin\) ;;' "$ROOT/scripts/tracegate-daemon.sh"; check "Darwin still takes the LaunchAgent path" $?
grep -qE '^[[:space:]]*bash "\$ROOT/scripts/test-tracegate-daemon-linux.sh"' "$ROOT/scripts/ci.sh"; check "ci.sh runs this test" $?

echo "tracegate-daemon linux: $pass passed, $fail failed"
[ "$fail" = 0 ]
