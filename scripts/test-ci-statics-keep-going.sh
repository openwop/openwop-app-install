#!/usr/bin/env bash
# Behaviour test for the gate's keep-going static checks (ADR 1252 D1): the block
# in scripts/ci.sh between `# >>> keep-going statics` and `# <<< keep-going statics`.
#
# It runs ci.sh's OWN code (extracted, not copied) in a throwaway shell and pins:
#   1. two failing checks are both recorded, the passing one between them runs,
#      and statics_verdict exits 1 naming both;
#   2. all green: statics_verdict returns 0 and prints nothing;
#   3. OPENWOP_CI_STATICS_KEEP_GOING=0: the first failure exits at once with its
#      own code, and nothing after it runs;
#   4. sc_in runs the command in the given directory and leaves the caller's
#      working directory where it was;
#   5. the EXIT path: a later unwrapped failure still prints the checks recorded
#      before it (statics_summary);
#   6. every `sc`/`sc_in` call site in ci.sh wraps an external command, never a
#      function or a subshell (a `||` would turn off `set -e` inside those).
# Offline; runs in well under a second.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CI="$ROOT/scripts/ci.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-statics-keep-going.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fails=0
ok() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1" >&2; fails=$((fails + 1)); }

BLOCK="$(sed -n '/^# >>> keep-going statics/,/^# <<< keep-going statics/p' "$CI")"
grep -q '^sc()' <<<"$BLOCK" && grep -q '^statics_verdict()' <<<"$BLOCK" \
  || { echo "test-ci-statics-keep-going: the keep-going block is gone from ci.sh" >&2; exit 1; }
printf '%s\n' "$BLOCK" > "$T/block.sh"

# A harness: the block, a `step` like ci.sh's, then the case's body.
run_case() { # run_case <body> [VAR=value…] → stdout+stderr in $T/out, exit code in $T/rc
  local body="$1"; shift
  cat > "$T/case.sh" <<EOF
set -euo pipefail
ROOT="$T"
step() { CI_LAST_STEP="\$*"; echo "STEP \$*"; }
. "$T/block.sh"
$body
EOF
  local rc=0
  env "$@" bash "$T/case.sh" > "$T/out" 2>&1 || rc=$?
  echo "$rc" > "$T/rc"
}

# 1. two reds, a green between them
run_case '
step "first"; sc false
step "second"; sc true; echo RAN-SECOND
step "third"; sc bash -c "exit 3"
statics_verdict
echo AFTER-VERDICT'
if [ "$(cat "$T/rc")" = 1 ] && grep -q 'RAN-SECOND' "$T/out" && grep -q '2 static check(s) failed' "$T/out" \
   && grep -q 'first — false (exit 1)' "$T/out" && grep -q 'third — bash -c exit 3 (exit 3)' "$T/out" \
   && ! grep -q 'AFTER-VERDICT' "$T/out"; then
  ok "two failing checks are both recorded; the verdict exits 1 and names both"
else bad "case 1 (rc $(cat "$T/rc")):"; sed 's/^/      /' "$T/out" >&2; fi

# 2. all green
run_case '
step "a"; sc true
step "b"; sc true
statics_verdict
echo AFTER-VERDICT'
if [ "$(cat "$T/rc")" = 0 ] && grep -q 'AFTER-VERDICT' "$T/out" && ! grep -q 'failed' "$T/out"; then
  ok "all green: the verdict passes silently"
else bad "case 2 (rc $(cat "$T/rc")):"; sed 's/^/      /' "$T/out" >&2; fi

# 3. fail-fast on request
run_case '
step "a"; sc bash -c "exit 4"
echo AFTER-FIRST
statics_verdict' OPENWOP_CI_STATICS_KEEP_GOING=0
if [ "$(cat "$T/rc")" = 4 ] && ! grep -q 'AFTER-FIRST' "$T/out"; then
  ok "OPENWOP_CI_STATICS_KEEP_GOING=0 stops at the first failure with its own exit code"
else bad "case 3 (rc $(cat "$T/rc")):"; sed 's/^/      /' "$T/out" >&2; fi

# 4. sc_in: the command runs in the directory; the caller stays put
mkdir -p "$T/sub"
run_case '
cd "$ROOT"; here="$(pwd)"
step "in"; sc_in "$ROOT/sub" bash -c "pwd > here.txt"
[ "$(pwd)" = "$here" ] && echo CWD-KEPT
statics_verdict'
if [ "$(cat "$T/rc")" = 0 ] && grep -q 'CWD-KEPT' "$T/out" && [ "$(cat "$T/sub/here.txt" 2>/dev/null)" = "$(cd "$T/sub" && pwd)" ]; then
  ok "sc_in runs from the directory and leaves the gate's cwd alone"
else bad "case 4 (rc $(cat "$T/rc")):"; sed 's/^/      /' "$T/out" >&2; fi

# 5. an unwrapped failure later still reports the recorded ones (ci.sh's EXIT trap calls statics_summary)
run_case '
trap "statics_summary" EXIT
step "early"; sc false
step "unwrapped"; false
echo NOT-REACHED'
if [ "$(cat "$T/rc")" = 1 ] && grep -q '1 static check(s) failed' "$T/out" && grep -q 'early — false' "$T/out" \
   && ! grep -q 'NOT-REACHED' "$T/out"; then
  ok "a later unwrapped failure stops the gate and the recorded failures are still printed"
else bad "case 5 (rc $(cat "$T/rc")):"; sed 's/^/      /' "$T/out" >&2; fi

# 6. every call site wraps an external command
sites="$(grep -nE '^\s*(if .*; then )?sc(_in)? ' "$CI" | grep -v '^\s*#' || true)"
[ -n "$sites" ] || { bad "no sc call sites found in ci.sh"; sites=""; }
bad_sites="$(printf '%s\n' "$sites" | grep -vE '(sc (node|bash) |sc_in "[^"]+" (node|npm) )' || true)"
if [ -z "$bad_sites" ] && grep -q '^statics_verdict$' "$CI" && grep -q "trap 'rc=\$?; statics_summary;" "$CI"; then
  ok "$(printf '%s\n' "$sites" | wc -l | tr -d ' ') call sites wrap only node/bash/npm; the verdict and the EXIT summary are wired"
else bad "call sites that wrap something other than an external command, or verdict/trap missing:"; printf '%s\n' "$bad_sites" | sed 's/^/      /' >&2; fi

if [ "$fails" -gt 0 ]; then echo "test-ci-statics-keep-going: $fails failure(s)" >&2; exit 1; fi
echo "test-ci-statics-keep-going: all cases pass"
