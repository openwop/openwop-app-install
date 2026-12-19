#!/usr/bin/env bash
# Behaviour test: the gate-tooling self-test lane runs when tooling changed, daily, and when unsure (ADR 1230 D3).
#
# Drives scripts/lib/selftests-lane.sh against a throwaway clone. It proves the
# lane is SKIPPED only when nothing under the tooling paths changed against the
# merge base AND a complete green run is recorded within the day; that every other
# case runs it (a tooling change committed, staged, unstaged or untracked; a stale
# or missing record; no origin/main); and that no setting skips it when tooling
# changed. Every decision is taken under `set -euo pipefail` in a subshell, exactly
# as ci.sh runs it. It also checks scripts/ci.sh is wired to the decision.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/selftests-lane.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }
unset OPENWOP_CI_SELFTESTS OPENWOP_CI_BASE_REF OPENWOP_CI_SELFTESTS_MAX_HOURS
# shellcheck source=lib/selftests-lane.sh
. "$ROOT/scripts/lib/selftests-lane.sh"

G init -q --bare -b main "$TMP/origin.git"
G clone -q "$TMP/origin.git" "$TMP/r" 2>/dev/null
R="$TMP/r"
( cd "$R" && mkdir -p scripts backend/typescript/src && echo a > scripts/a.sh && echo x > backend/typescript/src/x.ts && echo 22 > .nvmrc \
  && G add -A && G commit -qm base && G push -q origin main )
LEDGER="$(git -C "$R" rev-parse --path-format=absolute --git-common-dir)/ci-selftests.tsv"
# Exactly as ci.sh calls it: under `set -euo pipefail`, in a subshell, so a command
# that "fails" inside the decision shows up here as DIED instead of killing a gate
# silently (the review-lane BLOCK on #6608: a no-match grep ended every
# product-only gate).
decide() {
  local q="${1:-0}" out="$TMP/decide.out" rc
  # A plain statement, never inside `if`/`||`/`&&`: bash ignores errexit for
  # everything run in a condition, subshells included, so `if ( set -e; … )`
  # could not see the very failure this guards against.
  ( set -euo pipefail; selftests_decide "$R" "$q"; printf '%s\n%s\n' "$SELFTESTS_RUN" "$SELFTESTS_WHY" ) > "$out" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ]; then
    SELFTESTS_RUN="$(sed -n 1p "$out")"; SELFTESTS_WHY="$(sed -n 2p "$out")"
  else
    SELFTESTS_RUN="DIED"; SELFTESTS_WHY="selftests_decide exited non-zero under set -euo pipefail (as in ci.sh): $(tail -2 "$out")"
  fi
}
expect() { # expect <0|1> <label>
  if [ "$SELFTESTS_RUN" = "$1" ]; then ok "$2 → $( [ "$1" = 1 ] && echo RUN || echo skip) ($SELFTESTS_WHY)"; else bad "$2 → wanted RUN=$1, got $SELFTESTS_RUN ($SELFTESTS_WHY)"; fi
}

echo "selftests lane: required when tooling changed, daily otherwise, skipped only when provably unaffected"

decide; expect 1 "no change, never recorded (daily backstop)"
decide 1; expect 0 "no change, never recorded, quick mode (no backstop in quick checks)"
selftests_record "$R"
[ -s "$LEDGER" ] && ok "selftests_record writes the clone's ledger" || bad "ledger written at $LEDGER"
decide; expect 0 "no change, green within the day"

( cd "$R" && G checkout -q -b feat && echo y >> backend/typescript/src/x.ts && G commit -qam product )
decide; expect 0 "a product-only commit, green within the day"

echo b > "$R/scripts/new-tool.sh"
decide; expect 1 "an UNTRACKED file under scripts/"
rm -f "$R/scripts/new-tool.sh"
echo 23 > "$R/.nvmrc"
decide; expect 1 "an UNSTAGED .nvmrc change"
( cd "$R" && G add .nvmrc ); decide; expect 1 "a STAGED .nvmrc change"
( cd "$R" && G commit -qm nvmrc ); decide; expect 1 "a COMMITTED .nvmrc change"
( cd "$R" && G reset -q --hard HEAD~1 && mkdir -p docs && G mv scripts/a.sh docs/a.sh && G commit -qm move-out )
decide; expect 1 "a file MOVED out of scripts/ (rename detection must not hide the old path)"
( cd "$R" && G reset -q --hard HEAD~1 && echo c >> scripts/a.sh && G commit -qam tool )
decide; expect 1 "a committed scripts/ change"
decide 1; expect 1 "…in quick mode too"
OPENWOP_CI_SELFTESTS=0 decide; expect 1 "…and OPENWOP_CI_SELFTESTS=0 cannot skip them"
( cd "$R" && G reset -q --hard HEAD~1 )

printf '%s\t%s\t%s\n' "$(( $(date +%s) - 25 * 3600 ))" old abc >> "$LEDGER"
# The last row is what counts: append a stale one after the fresh one → stale.
decide; expect 1 "last green run 25 h ago (daily backstop)"
OPENWOP_CI_SELFTESTS_MAX_HOURS=48 decide; expect 0 "…unless the bound is raised to 48 h"
selftests_record "$R"
OPENWOP_CI_SELFTESTS=always decide; expect 1 "OPENWOP_CI_SELFTESTS=always (the old behaviour)"
OPENWOP_CI_BASE_REF=origin/nope decide; expect 1 "no merge base (unknown base ref) → fail-safe"
( cd "$R" && git remote remove origin )
decide; expect 1 "no origin/main at all → fail-safe"

# ci.sh is wired to the decision: both halves are guarded and a green join records.
CI="$ROOT/scripts/ci.sh"
grep -q '^selftests_decide "\$ROOT" "\$QUICK"$' "$CI" && ok "ci.sh decides once, before the in-line tooling tests" || bad "ci.sh calls selftests_decide"
grep -qE '^\[ "\$QUICK" = 1 \] \|\| \[ "\$SELFTESTS_RUN" != 1 \] \|\| bg_lane_start selftests run_selftests$' "$CI" \
  && ok "ci.sh starts the background selftests lane only when the decision says RUN" || bad "bg lane guarded by SELFTESTS_RUN"
awk '/^selftests_decide /{d=NR} /step "gate tooling: the gate.s own port\/process helpers/{g=NR} /^fi # ADR 1230 D3/{f=NR} /test-heavy.sh"$/{h=NR} END{exit !(d && d<g && g<h && h<f)}' "$CI" \
  && ok "ci.sh's in-line tooling tests (test-heavy.sh included) sit inside the RUN branch" || bad "in-line block guarded"
awk '/^run_selftests\(\) \{/{i=1} i && /^}/{i=0} i && /^  bash "\$ROOT\/scripts\/test-proofline-kit-lane\.sh"$/{h=1} END{exit !h}' "$CI" \
  && ok "run_selftests runs the proofline kit lane's own test (ADR 1237 P5)" || bad "run_selftests lists test-proofline-kit-lane.sh"
grep -q 'selftests_record "\$ROOT"' "$CI" && ok "ci.sh records a complete green run after the join" || bad "ci.sh records the green run"

echo
if [ "$fail" -eq 0 ]; then echo "selftests lane: ${pass}/${pass} passed"; else echo "selftests lane: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
