#!/usr/bin/env bash
# Behaviour test for the adopter check slot (ADR 1210 D2): a fork's
# scripts/adopter-check.sh, run by `npm run ci` and by the pre-push hook.
#
# It runs the REAL code, extracted, not copied:
#   1. the gate: ci.sh's block between `# >>> adopter check` and `# <<< adopter
#      check`, run as a mini gate under ci.sh's own `set -euo pipefail` against a
#      fake repo. Present-and-green passes and the gate carries on;
#      present-and-red stops the gate with the check's exit code; absent prints
#      "adopter check: none (skipped)" and carries on; present-but-not-executable
#      fails (a present check never skips). The block sits before ci.sh's quick
#      exit, so `npm run ci:quick` runs it too.
#   2. the pre-push hook (scripts/git-hooks/pre-push, copied into a temp git repo
#      with a stub ci.sh): red refuses the push and never starts the gate; green
#      and absent go on to the gate; the check does not eat git's ref lines on
#      stdin and does not inherit the hook's GIT_DIR.
#   3. the zip guard: build-whitelabel-zip.sh refuses an upstream tree that tracks
#      scripts/adopter-check.sh (it would overwrite each fork's own on sync), and
#      this repo tracks none.
# Offline; no suite runs.
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CI="$ROOT/scripts/ci.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-adopter-check.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fails=0
ok() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1" >&2; fails=$((fails + 1)); }

BLOCK="$(sed -n '/^# >>> adopter check/,/^# <<< adopter check/p' "$CI")"
grep -q '^adopter_check "\$ROOT" gate$' <<<"$BLOCK" || { echo "test-adopter-check: the adopter-check block is gone from ci.sh" >&2; exit 1; }

# A fake fork: the real helper, and a check that leaves a marker and exits $RC.
fork() { # fork <dir> <absent|green|red|noexec>
  rm -rf "$1"; mkdir -p "$1/scripts/lib"
  cp "$ROOT/scripts/lib/adopter-check.sh" "$1/scripts/lib/"
  [ "$2" = absent ] && return 0
  local rc=0; [ "$2" = red ] && rc=7
  printf '#!/usr/bin/env bash\necho "ctx=$OPENWOP_ADOPTER_CHECK_CONTEXT pwd=$(pwd -P) gitdir=${GIT_DIR:-unset}" > "%s/ran"\nread -r line && echo "stdin=$line" >> "%s/ran"\nexit %s\n' "$1" "$1" "$rc" > "$1/scripts/adopter-check.sh"
  [ "$2" = noexec ] || chmod +x "$1/scripts/adopter-check.sh"
}

echo "▶ gate (ci.sh's own block)"
gate() { # gate <dir> → output; status in $grc
  grc=0
  # A line on stdin, so a helper that forgets to close it goes red here instead of hanging.
  out="$(ROOT="$1" bash -c 'set -euo pipefail; step() { echo "▶ $*"; }; eval "$BLOCK"; echo GATE-CONTINUED' 2>&1 <<<"gate-stdin")" || grc=$?
}
export BLOCK
fork "$T/g" green; gate "$T/g"
[ "$grc" = 0 ] && grep -q GATE-CONTINUED <<<"$out" && [ -f "$T/g/ran" ] && ok "present and green: it runs and the gate carries on" || bad "green: rc=$grc out=$out"
grep -q "ctx=gate pwd=$(cd "$T/g" && pwd -P)" "$T/g/ran" 2>/dev/null && ok "it runs from the repo root with context=gate" || bad "context/cwd: $(cat "$T/g/ran" 2>/dev/null)"
grep -q '▶ adopter check' <<<"$out" && ok "it is a named gate step" || bad "no step banner: $out"
! grep -q '^stdin=' "$T/g/ran" && ok "...with stdin closed" || bad "the check read the gate's stdin: $(cat "$T/g/ran")"
fork "$T/r" red; gate "$T/r"
[ "$grc" = 7 ] && ! grep -q GATE-CONTINUED <<<"$out" && ok "present and red: the gate stops with the check's exit code (7)" || bad "red: rc=$grc out=$out"
grep -q 'adopter check: FAILED' <<<"$out" && ok "...and says the adopter check failed" || bad "red message: $out"
fork "$T/a" absent; gate "$T/a"
[ "$grc" = 0 ] && grep -q '^adopter check: none (skipped)$' <<<"$out" && grep -q GATE-CONTINUED <<<"$out" && ok "absent: prints 'adopter check: none (skipped)' and carries on" || bad "absent: rc=$grc out=$out"
fork "$T/n" noexec; gate "$T/n"
[ "$grc" != 0 ] && ! grep -q GATE-CONTINUED <<<"$out" && [ ! -f "$T/n/ran" ] && ok "present but not executable: the gate fails (never a silent skip)" || bad "noexec: rc=$grc out=$out"
block_line="$(grep -n '^# >>> adopter check' "$CI" | cut -d: -f1)"
quick_line="$(grep -n '^if \[ "\$QUICK" = 1 \]; then$' "$CI" | tail -1 | cut -d: -f1)"
[ -n "$quick_line" ] && [ "$block_line" -lt "$quick_line" ] && ok "the block runs before the quick-mode exit (ci:quick runs it too)" || bad "block at line $block_line, quick exit at ${quick_line:-?}"

echo "▶ pre-push hook"
push() { # push <dir> → $prc, $out; the stub gate leaves <dir>/gate-ran
  cp "$ROOT/scripts/git-hooks/pre-push" "$1/scripts/pre-push-hook"
  printf '#!/usr/bin/env bash\ntouch "%s/gate-ran"\n' "$1" > "$1/scripts/ci.sh"; chmod +x "$1/scripts/ci.sh"
  git -C "$1" init -q 2>/dev/null
  prc=0
  out="$(cd "$1" && GIT_DIR="$1/.git" bash scripts/pre-push-hook origin https://example.invalid/r.git 2>&1 <<<"refs/heads/x $(printf 'a%.0s' {1..40}) refs/heads/x $(printf '0%.0s' {1..40})")" || prc=$?
}
fork "$T/hg" green; push "$T/hg"
[ "$prc" = 0 ] && [ -f "$T/hg/ran" ] && [ -f "$T/hg/gate-ran" ] && ok "green: the check runs, then the gate" || bad "hook green: rc=$prc out=$out"
grep -q 'ctx=pre-push' "$T/hg/ran" && grep -q 'gitdir=unset' "$T/hg/ran" && ok "...with context=pre-push and without the hook's GIT_DIR" || bad "hook env: $(cat "$T/hg/ran")"
! grep -q '^stdin=' "$T/hg/ran" && ok "...and with stdin closed (git's ref lines are not the check's)" || bad "the check read the hook's stdin: $(cat "$T/hg/ran")"
fork "$T/hr" red; push "$T/hr"
[ "$prc" != 0 ] && [ ! -f "$T/hr/gate-ran" ] && grep -q 'push refused' <<<"$out" && ok "red: the push is refused before the gate starts" || bad "hook red: rc=$prc gate-ran=$([ -f "$T/hr/gate-ran" ] && echo yes) out=$out"
fork "$T/ha" absent; push "$T/ha"
[ "$prc" = 0 ] && [ -f "$T/ha/gate-ran" ] && grep -q '^adopter check: none (skipped)$' <<<"$out" && ok "absent: prints skipped and runs the gate" || bad "hook absent: rc=$prc out=$out"

echo "▶ white-label zip guard"
GUARD="$(sed -n '/^ADOPTER_PATHS=(/,/^fi$/p' "$ROOT/scripts/build-whitelabel-zip.sh")"
grep -q 'scripts/adopter-check.sh' <<<"$GUARD" && ok "ADOPTER_PATHS names scripts/adopter-check.sh" || bad "ADOPTER_PATHS does not name scripts/adopter-check.sh"
U="$T/upstream"; mkdir -p "$U/scripts"; git -C "$U" init -q
printf '#!/bin/sh\n' > "$U/scripts/adopter-check.sh"; git -C "$U" add scripts/adopter-check.sh
git -C "$U" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q -m fixture
zrc=0; zout="$(ROOT="$U" GUARD="$GUARD" bash -c 'set -euo pipefail; eval "$GUARD"; echo ZIP-CONTINUED' 2>&1)" || zrc=$?
[ "$zrc" != 0 ] && ! grep -q ZIP-CONTINUED <<<"$zout" && grep -q 'scripts/adopter-check.sh' <<<"$zout" && ok "an upstream that tracks one cannot build the zip" || bad "zip guard: rc=$zrc out=$zout"
# Upstream only: a fork tracks its own check by design. docs/steward/ is the
# upstream lane marker (build-whitelabel-zip.sh strips it from every bundle).
if [ -d "$ROOT/docs/steward" ]; then
  [ -z "$(git -C "$ROOT" ls-files -- scripts/adopter-check.sh)" ] && ok "openwop-app tracks no scripts/adopter-check.sh" || bad "openwop-app tracks scripts/adopter-check.sh — it belongs to forks"
else
  echo "  skip this repo's own tracking check (no docs/steward/: a fork, which may track its own)"
fi

echo
[ "$fails" -eq 0 ] && echo "== adopter-check: all passed ==" || { echo "== adopter-check: $fails failed ==" >&2; exit 1; }
