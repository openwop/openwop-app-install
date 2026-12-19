#!/usr/bin/env bash
# test-tracegate-daemon-plist.sh — `tracegate-daemon.sh install` writes a VALID plist
# with exactly ONE EnvironmentVariables dict (2026-12-08). Two defects were found in
# the installed agent on Pro-48:
#  - the bash -c command carries `&&`, written unescaped, so the plist was not XML
#    (plutil -lint failed; launchd tolerated it);
#  - a hand-added second EnvironmentVariables dict (OPENWOP_RELEASE_BUS_HOST) made
#    launchd honour only that one, so every tick ran with launchd's default PATH (no
#    node) and no HOME.
# The installer now escapes every string and puts extra env (--env K=V, and
# OPENWOP_RELEASE_BUS_HOST when set) into the one dict. Runs write_plist only: no
# launchctl, nothing installed. Needs plutil (macOS); elsewhere it reports a skip.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-daemon-plist.XXXXXX")"
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
check() { if [ "$2" = 0 ]; then echo "  ✓ $1"; pass=$((pass+1)); else echo "  ✗ $1${3:+ — $3}"; fail=$((fail+1)); fi; }
if ! command -v plutil >/dev/null 2>&1; then echo "tracegate-daemon plist: SKIPPED (no plutil: not macOS)"; exit 0; fi

gen() { # gen <out> [--env K=V]… — the daemon's write_plist, sourced, with a hostile PATH/HOME
  local out="$1"; shift
  ( export HOME="$T/h&o<me>" PATH="$PATH:/opt/a&b" OPENWOP_DAEMON_SOURCE_ONLY=1 OPENWOP_TRACEGATE_LEDGER="$T/ledger" \
      OPENWOP_TRACEGATE_TOOLS="$T/tools&x"
    . "$ROOT/scripts/tracegate-daemon.sh"
    set +e
    [ -n "${BUS:-}" ] && plist_env_add "OPENWOP_RELEASE_BUS_HOST=$BUS"
    while [ $# -gt 0 ]; do plist_env_add "$2" || exit 9; shift 2; done
    write_plist "$out" "$(tick_command)" )
}
x() { plutil -extract "$2" raw -o - "$1" 2>/dev/null; }

gen "$T/a.plist"
plutil -lint "$T/a.plist" >/dev/null 2>&1; check "the generated plist passes plutil -lint" $? "$(plutil -lint "$T/a.plist" 2>&1)"
n=$(grep -o '<key>EnvironmentVariables</key>' "$T/a.plist" | wc -l | tr -d ' ')
[ "$n" = 1 ]; check "exactly one EnvironmentVariables key" $? "$n"
cmd="$(x "$T/a.plist" ProgramArguments.2)"
[[ "$cmd" == *"&& git checkout -q --detach origin/main &&"* && "$cmd" == *"tools&x"* ]]; check "the bash -c command round-trips with its && intact" $? "$cmd"
[ "$(x "$T/a.plist" EnvironmentVariables.HOME)" = "$T/h&o<me>" ] && [[ "$(x "$T/a.plist" EnvironmentVariables.PATH)" == *"/opt/a&b" ]]
check "PATH and HOME round-trip (escaped, not mangled)" $?

BUS="MacBook-Pro-48" gen "$T/b.plist" --env OPENWOP_DAEMON_SPECULATE=off --env 'X_Y=a&b<c'
plutil -lint "$T/b.plist" >/dev/null 2>&1 && [ "$(grep -o '<key>EnvironmentVariables</key>' "$T/b.plist" | wc -l | tr -d ' ')" = 1 ]
check "with extra env: still lints, still one dict" $?
[ "$(x "$T/b.plist" EnvironmentVariables.OPENWOP_RELEASE_BUS_HOST)" = MacBook-Pro-48 ] \
  && [ "$(x "$T/b.plist" EnvironmentVariables.OPENWOP_DAEMON_SPECULATE)" = off ] \
  && [ "$(x "$T/b.plist" EnvironmentVariables.X_Y)" = 'a&b<c' ] \
  && [ -n "$(x "$T/b.plist" EnvironmentVariables.PATH)" ] && [ -n "$(x "$T/b.plist" EnvironmentVariables.HOME)" ]
check "OPENWOP_RELEASE_BUS_HOST and each --env land in the ONE dict beside PATH and HOME" $?

gen "$T/c.plist" --env A=1 --env A=2
[ "$(x "$T/c.plist" EnvironmentVariables.A)" = 2 ] && [ "$(grep -o '<key>A</key>' "$T/c.plist" | wc -l | tr -d ' ')" = 1 ]
check "a repeated --env key keeps the last value, once" $?
gen "$T/d.plist" --env PATH=/x 2>/dev/null; [ $? = 9 ]; check "--env PATH=… is refused (PATH and HOME are the installer's)" $?
gen "$T/e.plist" --env 'not a key' 2>/dev/null; [ $? = 9 ]; check "--env without KEY=VALUE is refused" $?
grep -qE 'install\) shift; install_agent "\$@"' "$ROOT/scripts/tracegate-daemon.sh"; check "the install command passes its arguments to install_agent" $?
grep -qE '^[[:space:]]*bash "\$ROOT/scripts/test-tracegate-daemon-plist.sh"' "$ROOT/scripts/ci.sh"; check "ci.sh runs this test" $?

echo "tracegate-daemon plist: $pass passed, $fail failed"
[ "$fail" = 0 ]
