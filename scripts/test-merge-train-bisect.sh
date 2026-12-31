#!/usr/bin/env bash
# ADR 0880 P0 — behaviour test for merge-train.sh's self-bisection.
#
# A throwaway origin with four PRs, one of which (#3) breaks the "gate". A fake
# `gh` merges for real (into the throwaway origin) and a fake `npm run ci` is red
# exactly when the tree contains BREAK. The expected outcome is the one the
# header promises: #1 #2 #4 land, #3 is named and left open, exit 1.
# Then the same trains with --no-bisect: nothing lands.
set -euo pipefail
# ADR 0991 — the scripts under test publish to the real cross-machine release
# bus by default; a test must never write to it.
export OPENWOP_RELEASE_BUS=off
# 2026-12-01: a train launched with OPENWOP_TRAIN_RETRY_RED=1 leaked it into its
# gate, and the "known-red head" case below then gated the head instead of
# skipping it. merge-train.sh now drops it before gating; this test drops it too,
# so a caller's value can never decide a case here. Same for the train variables.
unset OPENWOP_TRAIN_RETRY_RED TRACEGATE_TRAIN_ID TRACEGATE_TRAIN_PRS TRACEGATE_TRAIN OPENWOP_TRAIN_VERDICT_CMD
# ADR 1229: this file pins the bisection and verdict behaviour as it was before
# the retry-before-bisect and one-sided bisection (both on by default), so their
# gate counts stay exact here. scripts/test-merge-train-flaky.sh tests those two
# (and the flaky verdict, adaptive batches and the delta re-gate, whose tools
# this fixture does not copy, so they are inert here).
unset OPENWOP_TRAIN_ADR1229 OPENWOP_TRAIN_FLAKY OPENWOP_TRAIN_ADAPTIVE OPENWOP_TRAIN_DELTA_REGATE OPENWOP_CI_EXTRA_SERIAL_LIST
export OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off OPENWOP_TRAIN_ONE_SIDED=off
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mt-bisect.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }

setup() {
  rm -rf "$TMP/origin.git" "$TMP/repo" "$TMP/repo-train" "$TMP/repo-train.lock" "$TMP/bin"
  G init -q --bare -b main "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
  cd "$TMP/repo"
  mkdir -p scripts/lib backend/typescript frontend/react
  cp "$ROOT/scripts/merge-train.sh" scripts/
  [ ! -f "$ROOT/scripts/train-ready.mjs" ] || cp "$ROOT/scripts/train-ready.mjs" scripts/
  cp "$ROOT/scripts/lib/train-lock.sh" scripts/lib/
  cp "$ROOT/scripts/lib/remote-gate-train.sh" scripts/lib/
  if [ "${2:-0}" = 1 ]; then
    cp "$ROOT/scripts/release-freeze.sh" scripts/
  else
    printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh   # no freeze
  fi
  echo '{}' > backend/typescript/package-lock.json
  echo '{}' > frontend/react/package-lock.json
  [ "${1:-1}" = 0 ] || printf '{"version":1,"preset":"openwop"}\n' > hyvemind.json
  printf 'node_modules/\n' > .gitignore
  echo base > base.txt
  G add -A && G commit -qm base && G push -q origin main
  for n in 1 2 3 4; do
    G checkout -q -b "pr$n" main
    echo "$n" > "f$n.txt"
    [ "$n" = 3 ] && echo boom > BREAK
    G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
  done
  G checkout -q main
  mkdir -p "$TMP/bin"
  # Simulate a peer pushing after the tested tree was composed. Everything is
  # local: the API double reads this bare origin, not stale tracking refs.
  cat > "$TMP/bin/move-head" <<'FAKE'
#!/usr/bin/env bash
set -e
n="$1"
[ ! -f "$FAKE_DIR/head-moved-$n" ] || exit 0
w="$FAKE_DIR/move-head-worktree"
git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
git -C "$w" checkout -q "pr$n"
echo untested > "$w/head-moved-$n.txt"
git -C "$w" add "head-moved-$n.txt"
git -C "$w" -c user.email=t@t -c user.name=t commit -qm 'peer advances PR head'
git -C "$w" push -q origin "pr$n"
touch "$FAKE_DIR/head-moved-$n"
FAKE
  # fake gh: PR n is branch prN; merging it merges for real into the origin.
  cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
if [ "$1" = api ]; then
  if [[ "$*" = *enforcement=* ]]; then
    echo "$*" >> "$FAKE_DIR/freeze-updates"
  elif [ "${FAKE_FREEZE:-0}" = 1 ]; then
    printf '%s\n' '[{"id":1,"enforcement":"active","name":"release-freeze | holder=fixture | until=2099-01-01T00:00:00Z | reason=isolated test"}]'
  else
    echo '[]'
  fi
  exit 0
fi
n="$3"
case "$1 $2" in
  "pr view")
    if [ -f "$FAKE_DIR/merged-$n" ]; then st=MERGED; else st=OPEN; fi
    oid=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    case "$*" in
      *headRefName*) printf '%s\tmain\tpr%s\t%s\tfalse\n' "$st" "$n" "$oid" ;;
      *headRefOid*) printf '%s\t%s\n' "$st" "$oid" ;;
      *) echo "$st" ;;
    esac ;;
  "pr merge")
    echo "$n" >> "$FAKE_DIR/merge-requests"
    echo "$n $(cat "$FAKE_DIR/gates" 2>/dev/null | wc -l | tr -d ' ')" >> "$FAKE_DIR/merge-at-gate"
    [ "${FAKE_MOVE_HEAD_AT_MERGE:-0}" != 1 ] || move-head "$n"
    expected=""; shift 3
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --match-head-commit) expected="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    actual=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    if [ -n "$expected" ] && [ "$actual" != "$expected" ]; then
      touch "$FAKE_DIR/head-refused-$n"
      echo 'API refused: pull request head changed' >&2
      exit 1
    fi
    w="$FAKE_DIR/mergewt"; rm -rf "$w"
    git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pr$n" "origin/pr$n"
    git -C "$w" push -q origin main
    touch "$FAKE_DIR/merged-$n" ;;
esac
FAKE
  # fake npm/npx: installs are a mkdir; `npm run ci` is red iff BREAK is in the tree.
  cat > "$TMP/bin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json; echo "ci $PWD" >> "$FAKE_DIR/installs" ;;
  "run ci")
    echo "fake gate on $(git rev-parse --short HEAD): $(ls f*.txt 2>/dev/null | tr '\n' ' ')" >> "$FAKE_DIR/gates"
    echo "retry_red=${OPENWOP_TRAIN_RETRY_RED-unset} id=${TRACEGATE_TRAIN_ID-none} prs=${TRACEGATE_TRAIN_PRS-none}" >> "$FAKE_DIR/gate-env"
    echo "${OPENWOP_HEAVY_CLASS-unset}" >> "$FAKE_DIR/gate-heavy-class"
    [ ! -f BREAK ] || exit 1
    [ "${FAKE_ALWAYS_RED:-0}" = 0 ] || exit 1
    [ -z "${FAKE_RED_FIRST_N:-}" ] || [ "$(wc -l < "$FAKE_DIR/gates" | tr -d ' ')" -gt "$FAKE_RED_FIRST_N" ] || exit 1
    [ "${FAKE_MOVE_HEAD_DURING_GATE:-0}" = 0 ] || move-head "$FAKE_MOVE_HEAD_DURING_GATE" ;;
esac
FAKE
  cat > "$TMP/bin/npx" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "-y hyvemind@0.5.0 gate")
    echo gate >> "$FAKE_DIR/evidence-calls"
    npm run ci || exit $?
    git rev-parse 'HEAD^{tree}' > "$FAKE_DIR/evidence-tree" ;;
  "-y hyvemind@0.5.0 evidence")
    echo evidence >> "$FAKE_DIR/evidence-calls"
    [ "${FAKE_EVIDENCE_FAIL:-0}" != 1 ] &&
      [ "$(cat "$FAKE_DIR/evidence-tree")" = "$(git rev-parse 'HEAD^{tree}')" ] ;;
  "-y npm@10.9.8 ci") shift 2; exec npm "$@" ;;
  *) echo "unexpected npx invocation: $*" >&2; exit 2 ;;
esac
FAKE
  # fake Tracegate verdict (OPENWOP_TRAIN_VERDICT_CMD): the Nth call answers the
  # Nth entry of FAKE_VERDICT_SEQ (the last one repeats); logs commit, train, PRs.
  cat > "$TMP/bin/fake-verdict" <<'FAKE'
#!/usr/bin/env bash
echo "$1 $2 $3" >> "$FAKE_DIR/verdicts"
n=$(wc -l < "$FAKE_DIR/verdicts" | tr -d ' ')
IFS=, read -r -a seq <<< "${FAKE_VERDICT_SEQ:-bisect}"
i=$(( n - 1 )); [ "$i" -lt "${#seq[@]}" ] || i=$(( ${#seq[@]} - 1 ))
printf '{"red":true,"verdict":"%s","reason":"fake reason %s"}\n' "${seq[$i]}" "$n"
FAKE
  chmod +x "$TMP/bin/gh" "$TMP/bin/npm" "$TMP/bin/npx" "$TMP/bin/move-head" "$TMP/bin/fake-verdict"
  rm -rf "$TMP/fake"; mkdir -p "$TMP/fake"
}

run_train() {
  ( cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_REPO="$TMP/repo" FAKE_ORIGIN="$TMP/origin.git" \
      RELEASE_FREEZE_REPO=fixture/repo OPENWOP_TRAIN_DIR="$TMP/repo-train" bash scripts/merge-train.sh "$@" > "$TMP/out" 2>&1; echo $? )
}
landed() { git -C "$TMP/repo" fetch -q origin; git -C "$TMP/repo" ls-tree --name-only origin/main | tr '\n' ' '; }

echo "▶ merge-train bisection"
setup
rc=$(run_train 1 2 3 4)
[ "$rc" = 1 ] && ok "a train with a red PR exits 1" || bad "exit $rc (want 1): $(tail -5 "$TMP/out")"
files="$(landed)"
for f in f1.txt f2.txt f4.txt; do
  case "$files" in *"$f"*) ok "$f landed (its PR was green)";; *) bad "$f did NOT land — main has: $files";; esac
done
case "$files" in *f3.txt*|*BREAK*) bad "the red PR #3 landed";; *) ok "the red PR #3 did not land";; esac
grep -q 'RED, left open: #3$' "$TMP/out" && ok "it names #3 as the culprit" || bad "culprit not named: $(tail -3 "$TMP/out")"
gates=$(wc -l < "$TMP/fake/gates" | tr -d ' ')
[ "$gates" -le 5 ] && ok "it took $gates gates (≤ 5 for 4 PRs)" || bad "it took $gates gates"
# Every merge kept the invariant: main's tree is the tree that was gated.
grep -q 'is NOT the gated tree' "$TMP/out" && bad "a merge landed an ungated tree" || ok "every merge landed a gated tree"

echo "▶ merge-train, a head that was already red is skipped, not re-gated"
# 2026-11-29: #6391's red head rode five trains in a row.
before=$(wc -l < "$TMP/fake/gates" | tr -d ' ')
rc=$(run_train 3)
[ "$rc" = 1 ] && grep -q 'SKIP #3: head .* was already red' "$TMP/out" && ok "the culprit's unchanged head is skipped (exit 1)" || bad "known-red head: rc $rc, $(tail -3 "$TMP/out")"
[ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = "$before" ] && ok "...without running a gate" || bad "a gate ran for a known-red head"
rc=$(OPENWOP_TRAIN_RETRY_RED=1 run_train 3)
[ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" -gt "$before" ] && ok "OPENWOP_TRAIN_RETRY_RED=1 gates it anyway" || bad "retry switch did not gate"
( cd "$TMP/repo" && G checkout -q pr3 && G pull -q origin pr3 && G rm -q BREAK && G commit -qm fix3 && G push -q origin pr3 && G checkout -q main ) >/dev/null 2>&1
rc=$(run_train 3)
[ "$rc" = 0 ] && ok "a NEW head (the fix) is gated and lands" || bad "fixed head: rc $rc, $(tail -3 "$TMP/out")"

echo "▶ merge-train, OPENWOP_TRAIN_REQUIRE_READY=1 gates only heads that already passed"
# 2026-11-30: a train should test the COMBINATION of PRs whose own heads passed.
# A green pre-gate verdict (scripts/train-ready.mjs) is what READY means here.
setup
ready_verdict() { # ready_verdict <pr> <verdict>
  local oid; oid="$(git --git-dir="$TMP/origin.git" rev-parse "refs/heads/pr$1")"
  mkdir -p "$TMP/repo/.git/tracegate"
  printf '%s\t%s\t%s\tabc123abc123\t%s\tgreen\tgreen\t-\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$oid" "$2" >> "$TMP/repo/.git/tracegate/pregate-verdicts.tsv"
}
ready_verdict 1 green; ready_verdict 2 green; ready_verdict 3 red
rc=$(OPENWOP_TRAIN_REQUIRE_READY=1 run_train 1 2 3 4)
[ "$rc" = 0 ] && ok "a train of READY and non-READY PRs gates the READY ones and exits 0" || bad "require-ready: rc $rc, $(tail -5 "$TMP/out")"
grep -q 'SKIP #3: not READY (RED: pre-gate red' "$TMP/out" && grep -q 'SKIP #4: not READY (UNKNOWN: no pre-gate verdict' "$TMP/out" \
  && ok "...each dropped PR gets a SKIP line saying why" || bad "SKIP lines missing: $(grep -E 'SKIP|READY' "$TMP/out")"
files="$(landed)"
case "$files" in *f1.txt*f2.txt*) ok "...the READY PRs landed";; *) bad "READY PRs did not land: $files";; esac
case "$files" in *f3.txt*|*f4.txt*|*BREAK*) bad "a non-READY PR landed: $files";; *) ok "...and no non-READY PR rode the train";; esac
[ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 1 ] && ok "...in one gate (no bisect: the red head never boarded)" || bad "it took $(wc -l < "$TMP/fake/gates") gates"
rc=$(OPENWOP_TRAIN_REQUIRE_READY=1 run_train 4)
[ "$rc" = 1 ] && grep -q 'no PR.s current head is READY' "$TMP/out" && [ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 1 ] \
  && ok "a train with no READY PR exits 1 without a gate" || bad "none ready: rc $rc, $(tail -3 "$TMP/out")"
printf '#!/usr/bin/env node\nprocess.exit(1)\n' > "$TMP/repo/scripts/train-ready.mjs"
rc=$(OPENWOP_TRAIN_REQUIRE_READY=1 run_train 4)
[ "$rc" = 1 ] && grep -q 'could not classify the heads' "$TMP/out" && [ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 1 ] \
  && ok "a selector that cannot answer refuses the train (fails closed, no gate)" || bad "broken selector: rc $rc, $(tail -3 "$TMP/out")"
rc=$(run_train 4)
[ "$rc" = 0 ] && ok "without the flag an UNKNOWN head still gates and lands (off by default)" || bad "flag off: rc $rc, $(tail -3 "$TMP/out")"

echo "▶ merge-train, root dependencies (missing, unchanged, changed)"
# The root installed only when node_modules was MISSING, so a root devDependency
# (#5586, tracegate-ci) never reached a train worktree that already had one.
setup
( cd "$TMP/repo" && echo '{"v":1}' > package-lock.json && G add package-lock.json && G commit -qm "root lock" && G push -q origin main
  G checkout -q -b pr5 main && echo '{"v":2}' > package-lock.json && G add package-lock.json && G commit -qm pr5 && G push -q origin pr5
  G checkout -q main ) >/dev/null 2>&1
rc=$(run_train 1)
[ "$rc" = 0 ] && grep -q 'repo-train$' "$TMP/fake/installs" && ok "a train with no root node_modules installs the root" || bad "no root install on first train (rc $rc): $(cat "$TMP/fake/installs" 2>/dev/null)"
: > "$TMP/fake/installs"; sleep 1.1
rc=$(run_train 2)
[ "$rc" = 0 ] && ! grep -q 'repo-train$' "$TMP/fake/installs" && ok "  ...a rebuild that rewrites the same root lockfile does not reinstall" || bad "root reinstalled on an unchanged lockfile (rc $rc)"
: > "$TMP/fake/installs"; sleep 1.1
rc=$(run_train 5)
[ "$rc" = 0 ] && grep -q 'repo-train$' "$TMP/fake/installs" && ok "  ...a PR that changes the root lockfile reinstalls the root" || bad "a changed root lockfile was NOT reinstalled (rc $rc): $(cat "$TMP/fake/installs" 2>/dev/null)"

echo "▶ merge-train --no-bisect"
setup
rc=$(run_train --no-bisect 1 2 3 4)
[ "$rc" = 1 ] && ok "a red train exits 1" || bad "exit $rc"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "something landed despite --no-bisect";; *) ok "nothing landed";; esac

echo "▶ merge-train, a red that is NOT a PR (every failing file passes alone)"
# 2026-11-28/29: every openwop-app train reds on the SAME one test that passes
# alone, and bisecting it held the machine's one slot for hours to merge nothing.
notpr() { OPENWOP_TRAIN_RED_FILES_CMD='echo backend/typescript/test/suite-only.test.ts' OPENWOP_TRAIN_ISOLATE_CMD="${1:-exit 0}" run_train "${@:2}"; }
setup
rc=$(FAKE_ALWAYS_RED=1 notpr 'exit 0' 1 2 4)
[ "$rc" = 1 ] && ok "a train red twice on a suite-only test exits 1" || bad "exit $rc (want 1): $(tail -4 "$TMP/out")"
[ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 2 ] && ok "...after exactly two gates (one re-gate, no bisection)" || bad "it took $(wc -l < "$TMP/fake/gates") gates"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "something landed on a red gate";; *) ok "...and nothing landed";; esac
grep -q 'NOT A PR, left open: #1 2 4 — fix the test first: backend/typescript/test/suite-only.test.ts' "$TMP/out" && ok "...and it names the test, not a PR" || bad "not-a-PR summary missing: $(tail -3 "$TMP/out")"
grep -q 'RED, left open' "$TMP/out" && bad "...but it still blamed a PR" || ok "...and blames no PR"

echo "▶ merge-train, a one-off red that passes alone is re-gated, then lands"
setup
rc=$(FAKE_RED_FIRST_N=1 notpr 'exit 0' 1 2 4)
[ "$rc" = 0 ] && ok "a train red once on a suite-only test, green on the re-gate, exits 0" || bad "exit $rc: $(tail -4 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and all three PRs landed";; *) bad "did not land: $(landed)";; esac
[ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 2 ] && ok "...in two gates" || bad "it took $(wc -l < "$TMP/fake/gates") gates"

echo "▶ merge-train, a failing file that ALSO fails alone still bisects to the culprit"
setup
rc=$(notpr 'exit 1' 1 2 3 4)
[ "$rc" = 1 ] && grep -q 'RED, left open: #3$' "$TMP/out" && ok "a real red bisects and names #3" || bad "real red: rc $rc, $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and the green PRs landed";; *) bad "green PRs missing: $(landed)";; esac
grep -q 'NOT A PR' "$TMP/out" && bad "...but it called a real red not-a-PR" || ok "...and never calls it not-a-PR"

echo "▶ merge-train, OPENWOP_TRAIN_FLAKE_CHECK=0 bisects as before"
setup
rc=$(OPENWOP_TRAIN_FLAKE_CHECK=0 FAKE_ALWAYS_RED=1 notpr 'exit 0' 1 2)
[ "$rc" = 1 ] && grep -q 'train RED — bisecting' "$TMP/out" && ! grep -q 'NOT A PR' "$TMP/out" && ok "the check can be switched off" || bad "off switch: rc $rc, $(tail -3 "$TMP/out")"

# ── 2026-12-01: Tracegate's bisect verdict (tracegate-ci 720b219) ─────────────
# Before a red is bisected or blamed, the train asks the verdict for the gated
# commit and this train's id. do-not-bisect:* stops it: nothing more merges, no PR
# is blamed, no head is recorded red. `bisect` changes nothing.
vtrain() { OPENWOP_TRAIN_VERDICT_CMD="$TMP/bin/fake-verdict \"\$@\"" run_train "$@"; }
redheads() { cat "$TMP/repo/.git/train-red-heads.tsv" 2>/dev/null | wc -l | tr -d ' '; }
ngates() { cat "$TMP/fake/gates" 2>/dev/null | wc -l | tr -d ' '; }

echo "▶ merge-train verdict (a): do-not-bisect:environment stops the bisect, nothing blamed"
setup
rc=$(FAKE_ALWAYS_RED=1 FAKE_VERDICT_SEQ=bisect,do-not-bisect:environment vtrain 1 2 3 4)
[ "$rc" = 1 ] && ok "a train whose halves are red for the environment exits 1" || bad "exit $rc (want 1): $(tail -4 "$TMP/out")"
[ "$(ngates)" = 3 ] && ok "...after exactly three gates (the train, then both halves; no deeper bisect)" || bad "it took $(ngates) gates"
grep -q 'STOPPED on do-not-bisect:environment .*environment/load, not a PR' "$TMP/out" && ok "...and says environment/load, not a PR" || bad "no stop line: $(tail -4 "$TMP/out")"
grep -q 'left open: #1 2 3 4$' "$TMP/out" && ok "...leaving every PR open" || bad "open PRs not named: $(grep 'left open' "$TMP/out")"
grep -q 'RED, left open' "$TMP/out" && bad "...but it blamed a PR" || ok "...and blames no PR"
[ ! -e "$TMP/fake/merge-requests" ] && ok "...and merges nothing" || bad "a merge was requested: $(cat "$TMP/fake/merge-requests")"
[ "$(redheads)" = 0 ] && ok "...and records no head in train-red-heads.tsv" || bad "red heads recorded: $(cat "$TMP/repo/.git/train-red-heads.tsv")"
grep -q 'fake reason 2' "$TMP/out" && ok "...and prints the verdict's reason" || bad "reason not printed"

echo "▶ merge-train verdict (b): do-not-bisect:load stops at the first red, nothing blamed"
setup
rc=$(FAKE_ALWAYS_RED=1 FAKE_VERDICT_SEQ=do-not-bisect:load vtrain 1 2 4)
[ "$rc" = 1 ] && [ "$(ngates)" = 1 ] && ok "a load red exits 1 after ONE gate, without bisecting" || bad "load: rc $rc, $(ngates) gates"
grep -q 'STOPPED on do-not-bisect:load .*environment/load, not a PR' "$TMP/out" && ! grep -q 'RED, left open' "$TMP/out" && ok "...and blames no PR" || bad "load stop line: $(tail -4 "$TMP/out")"
[ ! -e "$TMP/fake/merge-requests" ] && [ "$(redheads)" = 0 ] && ok "...merges nothing and records no red head" || bad "load merged or recorded"
setup
rc=$(FAKE_VERDICT_SEQ=do-not-bisect:load vtrain 3)
[ "$rc" = 1 ] && [ "$(redheads)" = 0 ] && ok "a one-PR train red for load records NO red head" || bad "one-PR load: rc $rc, $(redheads) red heads"
before=$(ngates); rc=$(vtrain 3)
[ "$(ngates)" -gt "$before" ] && ok "...so its unchanged head is gated again next time, not skipped" || bad "the load red head was skipped as known-red"

echo "▶ merge-train verdict (c): bisect continues exactly as before"
setup
rc=$(FAKE_VERDICT_SEQ=bisect vtrain 1 2 3 4)
[ "$rc" = 1 ] && grep -q 'RED, left open: #3$' "$TMP/out" && ok "bisect names #3" || bad "bisect: rc $rc, $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and the green PRs landed";; *) bad "green PRs missing: $(landed)";; esac
[ -s "$TMP/fake/verdicts" ] && ok "...and the verdict was asked ($(wc -l < "$TMP/fake/verdicts" | tr -d ' ') times)" || bad "the verdict was never asked"
[ "$(redheads)" = 1 ] && ok "...and the culprit's head is recorded red" || bad "red heads: $(redheads)"
grep -q 'is NOT the gated tree' "$TMP/out" && bad "a merge landed an ungated tree" || ok "...every merge landed a gated tree"
ids="$(sed 's/.* id=\([^ ]*\) .*/\1/' "$TMP/fake/gate-env" | sort -u | wc -l | tr -d ' ')"
[ "$ids" = 1 ] && ! grep -q 'id=none' "$TMP/fake/gate-env" && ok "every gate of one train got the same TRACEGATE_TRAIN_ID" || bad "train ids: $(cat "$TMP/fake/gate-env")"
[ "$(sed -n 's/.* prs=//p' "$TMP/fake/gate-env" | paste -sd' ' -)" = "1,2,3,4 1,2 3,4 3 4" ] && ok "...and each gate its own TRACEGATE_TRAIN_PRS" || bad "train PRs: $(sed -n 's/.* prs=//p' "$TMP/fake/gate-env" | paste -sd' ' -)"
cut -d' ' -f2 "$TMP/fake/verdicts" | sort -u | grep -qx "$(sed -n '1s/.* id=\([^ ]*\) .*/\1/p' "$TMP/fake/gate-env")" && ok "...and the verdict is asked for that train" || bad "verdict train: $(cat "$TMP/fake/verdicts")"
setup
rc=$(vtrain 1); first="$(sed -n '1s/.* id=\([^ ]*\) .*/\1/p' "$TMP/fake/gate-env")"
rc=$(vtrain 2); second="$(sed -n '2s/.* id=\([^ ]*\) .*/\1/p' "$TMP/fake/gate-env")"
[ -n "$first" ] && [ -n "$second" ] && [ "$second" != "$first" ] && ok "a new train invocation gets a new train id" || bad "train ids: $(cat "$TMP/fake/gate-env")"

echo "▶ merge-train blame (ADR 1253 D3): advisory, asked once per red, settled after the bisect"
# A fake scripts/train-blame.mjs in the fixture repo logs how it was called. It
# must change NOTHING about the train: same exit, same culprit, same gates,
# whether it answers, fails, or is switched off.
fake_blame() {
  cat > "$TMP/repo/scripts/train-blame.mjs" <<'FAKE'
import fs from 'node:fs';
fs.appendFileSync(`${process.env.FAKE_DIR}/blame`, process.argv.slice(2).join(' ') + '\n');
if (process.env.FAKE_BLAME_FAIL) { console.error('boom'); process.exit(3); }
if (process.argv[2] === 'predict') console.log('blame (advisory): named #3 — fake');
FAKE
  ( cd "$TMP/repo" && G add scripts/train-blame.mjs && G commit -qm 'fake blame' && G push -q origin main ) >/dev/null 2>&1
}
setup; fake_blame
rc=$(FAKE_VERDICT_SEQ=bisect vtrain 1 2 3 4); base_gates=$(ngates)
[ "$rc" = 1 ] && grep -q 'RED, left open: #3$' "$TMP/out" && ok "with blame on, the bisect still names #3 (exit 1)" || bad "blame on: rc $rc, $(tail -3 "$TMP/out")"
grep -q '^  blame (advisory): named #3 — fake$' "$TMP/out" && ok "...and the advisory line is printed under the verdict" || bad "no advisory line: $(grep -n 'blame' "$TMP/out" | head -3)"
tid="$(sed -n '1s/.* id=\([^ ]*\) .*/\1/p' "$TMP/fake/gate-env")"
first="$(sed -n '1p' "$TMP/fake/blame")"
case "$first" in "predict --head "*" --base "*" --train $tid --cars 1="*",2="*",3="*",4="*) ok "...asked for the whole train first, with every car and its head";; *) bad "first blame call: $first";; esac
oid3="$(git -C "$TMP/repo" rev-parse origin/pr3)"
case "$first" in *"3=$oid3"*) ok "...and car 3's head is the PR's own head";; *) bad "car 3 head not $oid3 in: $first";; esac
[ "$(tail -1 "$TMP/fake/blame")" = "actual --train $tid --culprits 3" ] && ok "...and the bisect's answer is logged last (actual: #3)" || bad "last blame call: $(tail -1 "$TMP/fake/blame")"
[ "$(grep -c '^actual ' "$TMP/fake/blame")" = 1 ] && ok "...exactly once" || bad "actual logged $(grep -c '^actual ' "$TMP/fake/blame") times"
setup; fake_blame
rc=$(FAKE_BLAME_FAIL=1 FAKE_VERDICT_SEQ=bisect vtrain 1 2 3 4)
[ "$rc" = 1 ] && grep -q 'RED, left open: #3$' "$TMP/out" && [ "$(ngates)" = "$base_gates" ] && ok "a blame tool that FAILS changes nothing: same exit, culprit and gate count" || bad "failing blame: rc $rc, $(ngates) gates (want $base_gates), $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and the green PRs still land";; *) bad "green PRs missing: $(landed)";; esac
setup; fake_blame
rc=$(OPENWOP_TRAIN_BLAME=off FAKE_VERDICT_SEQ=bisect vtrain 1 2 3 4)
[ "$rc" = 1 ] && [ ! -e "$TMP/fake/blame" ] && grep -q 'RED, left open: #3$' "$TMP/out" && ok "OPENWOP_TRAIN_BLAME=off never calls it" || bad "blame off: rc $rc, calls: $(cat "$TMP/fake/blame" 2>/dev/null)"
setup; fake_blame
rc=$(FAKE_ALWAYS_RED=1 FAKE_VERDICT_SEQ=do-not-bisect:load vtrain 1 2 4)
grep -q '^predict ' "$TMP/fake/blame" && ! grep -q '^actual ' "$TMP/fake/blame" && ok "a do-not-bisect stop logs the prediction and NO actual (there is no bisect result)" || bad "stop: $(cat "$TMP/fake/blame" 2>/dev/null)"
setup; fake_blame
rc=$(FAKE_VERDICT_SEQ=bisect vtrain --no-bisect 1 2 3 4)
grep -q '^predict ' "$TMP/fake/blame" && ! grep -q '^actual ' "$TMP/fake/blame" && ok "--no-bisect logs NO actual (every car is blamed, which is not a bisect answer)" || bad "--no-bisect: rc $rc, $(cat "$TMP/fake/blame" 2>/dev/null)"
setup; fake_blame
rc=$(vtrain 1 2)
[ "$rc" = 0 ] && [ ! -e "$TMP/fake/blame" ] && ok "a green train never asks" || bad "green train: rc $rc, calls: $(cat "$TMP/fake/blame" 2>/dev/null)"

echo "▶ merge-train verdict (d): both halves are gated before either is acted on"
setup
rc=$(vtrain 1 2 3 4)
g2="$(sed -n '2p' "$TMP/fake/gates" | sed 's/.*: //')"; g3="$(sed -n '3p' "$TMP/fake/gates" | sed 's/.*: //')"
[ "$g2" = "f1.txt f2.txt " ] && [ "$g3" = "f3.txt f4.txt " ] && ok "gates 2 and 3 are the two halves, on the same main" || bad "gates: $(cat "$TMP/fake/gates")"
[ "$(head -1 "$TMP/fake/merge-at-gate" | cut -d' ' -f2)" -ge 3 ] && ok "...and the first merge came only after both were gated" || bad "merge before both halves: $(cat "$TMP/fake/merge-at-gate")"
[ "$(ngates)" -le 5 ] && ok "...in $(ngates) gates (≤ 5 for 4 PRs)" || bad "it took $(ngates) gates"
setup
rc=$(vtrain 3 1 2 4)
[ "$rc" = 1 ] && grep -q 'RED, left open: #3$' "$TMP/out" && ok "a red LEFT half: the green right half merges first, the left recurses and names #3" || bad "left-red: rc $rc, $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and #1 #2 #4 landed";; *) bad "landed: $(landed)";; esac
grep -q 'is NOT the gated tree' "$TMP/out" && bad "a merge landed an ungated tree" || ok "...every merge with the tree check"
setup
rc=$(FAKE_RED_FIRST_N=1 vtrain 1 2 4)
[ "$rc" = 0 ] && ok "both halves green: exit 0" || bad "both-green: rc $rc, $(tail -4 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...all three landed";; *) bad "landed: $(landed)";; esac
grep -q 'main moved — rebuilding the train on the new main and re-gating' "$TMP/out" && [ "$(ngates)" = 4 ] && ok "...the second green half found main moved and was rebuilt and re-gated (4 gates)" || bad "no main-moved retry: $(ngates) gates"

echo "▶ merge-train (e): OPENWOP_TRAIN_RETRY_RED never reaches the gate"
setup
rc=$(OPENWOP_TRAIN_RETRY_RED=1 run_train 1 2 4)
[ "$rc" = 0 ] && [ -s "$TMP/fake/gate-env" ] && ! grep -qv '^retry_red=unset ' "$TMP/fake/gate-env" && ok "the gate ran with OPENWOP_TRAIN_RETRY_RED unset" || bad "the gate saw: $(cat "$TMP/fake/gate-env" 2>/dev/null) (rc $rc)"

echo "▶ merge-train, all green"
setup
rc=$(run_train 1 2 4)
[ "$rc" = 0 ] && ok "a green train exits 0" || bad "exit $rc: $(tail -5 "$TMP/out")"
[ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 1 ] && ok "in exactly one gate" || bad "in $(wc -l < "$TMP/fake/gates") gates"
[ "$(cat "$TMP/fake/evidence-calls" 2>/dev/null)" = $'gate\nevidence' ] && ok "records and checks evidence on the train tree" || bad "the gate bypassed the pinned evidence wrapper"

echo "▶ merge-train, passing CI but rejected evidence"
setup
rc=$(FAKE_EVIDENCE_FAIL=1 run_train --no-bisect 1 2 4)
[ "$rc" = 1 ] && ok "rejected evidence makes the train red" || bad "exit $rc (want 1 for rejected evidence)"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "something landed despite rejected evidence";; *) ok "rejected evidence prevents every merge";; esac

echo "▶ merge-train, white-label adopter without Hyvemind configuration"
setup 0
rc=$(run_train 1 2 4)
[ "$rc" = 0 ] && [ "$(wc -l < "$TMP/fake/gates" | tr -d ' ')" = 1 ] && ok "an unconfigured adopter still runs one full CI gate" || bad "adopter gate: rc $rc"
[ ! -e "$TMP/fake/evidence-calls" ] && grep -q 'no Hyvemind record' "$TMP/out" && ok "the adopter result does not claim Hyvemind evidence" || bad "adopter evidence was misreported"

echo "▶ merge-train, a later car advances during the gate"
setup
rc=$(FAKE_MOVE_HEAD_DURING_GATE=2 run_train 1 2)
[ "$rc" = 1 ] && ok "an advanced head stops the train" || bad "advanced-head exit $rc"
[ ! -e "$TMP/fake/merge-requests" ] && ok "all heads are checked before the first merge" || bad "a merge was requested before discovering the later changed head"
case "$(landed)" in *f1.txt*|*f2.txt*|*head-moved*) bad "a changed-head train landed code";; *) ok "main stays unchanged when a later PR head moves";; esac

echo "▶ merge-train, a head races the final check"
setup
rc=$(FAKE_MOVE_HEAD_AT_MERGE=1 run_train 1)
[ "$rc" = 1 ] && [ -f "$TMP/fake/head-refused-1" ] && ok "GitHub's head precondition refuses the race" || bad "head race bypassed API precondition (exit $rc)"
case "$(landed)" in *f1.txt*|*head-moved*) bad "an untested raced head landed";; *) ok "the raced head never reaches main";; esac

echo "▶ merge-train, the legacy helper keeps the same head precondition"
setup 1 1
rc=$(OPENWOP_FREEZE_HOLDER=fixture FAKE_FREEZE=1 FAKE_MOVE_HEAD_AT_MERGE=1 run_train 1)
[ "$rc" = 1 ] && [ -f "$TMP/fake/head-refused-1" ] && ok "the helper forwards the head precondition" || bad "the helper lost the head precondition (exit $rc)"
case "$(landed)" in *f1.txt*|*head-moved*) bad "the helper merged an untested head";; *) ok "the helper also leaves main unchanged";; esac
grep -q 'enforcement=active' "$TMP/fake/freeze-updates" && ok "the isolated helper restores its fixture ruleset after refusal" || bad "the fixture ruleset was not restored"

echo "▶ merge-train, a car that cannot be merged says WHY (git's own reason)"
# No git identity (a fresh machine, the remote gate VM before 2026-11-02): the
# train's local merge fails, and merge-train used to call that "does not merge
# cleanly ... Rebase it". useConfigOnly makes git refuse a guessed identity on
# every machine, so this case cannot pass on a host whose hostname yields one.
setup
rc=$(env -u EMAIL -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.useConfigOnly GIT_CONFIG_VALUE_0=true \
  bash -c "$(declare -f run_train); TMP='$TMP'; run_train --dry-run 1")
[ "$rc" = 1 ] && ok "a train whose merge git refuses exits 1" || bad "no-identity exit $rc (want 1)"
grep -q 'did not merge onto main.*git said:.*\(email\|identity\|who you are\)' "$TMP/out" \
  && ok "...and prints git's own reason (no identity), not a guess" || bad "git's reason missing: $(tail -3 "$TMP/out")"
grep -q 'Rebase it' "$TMP/out" && bad "...but still told the author to rebase a car with no conflict" || ok "...and does not say 'Rebase it' when nothing conflicts"

# A real conflict keeps the rebase advice.
setup
( cd "$TMP/repo" && G checkout -q -b pr5 main && echo conflict > f1.txt && G add -A && G commit -qm pr5 && G push -q origin pr5 && G checkout -q main )
rc=$(run_train --dry-run 1 5)
[ "$rc" = 1 ] && grep -q '#5 did not merge onto main.*CONFLICT' "$TMP/out" && grep -q 'Rebase it' "$TMP/out" \
  && ok "a real conflict names it and keeps 'Rebase it'" || bad "conflict report: rc $rc, $(tail -3 "$TMP/out")"

# ── ADR 0863 D9 P6: remote first ─────────────────────────────────────────────
# A fake PINNED controller (<config>/install/<policy>/remote-gate.mjs) scripts the
# remote outcome; the fake `npm run ci` counts every LOCAL gate.
remote_setup() {
  local conf="$TMP/ociconf"; rm -rf "$conf"; mkdir -p "$conf/install/p0"
  printf '{"policySha256":"p0"}\n' > "$conf/runner.json"
  cat > "$conf/install/p0/remote-gate.mjs" <<'FAKE'
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2); const arg = n => a[a.indexOf(n) + 1];
const repo = arg('--repo'); const mode = process.env.FAKE_REMOTE || 'green';
appendFileSync(process.env.FAKE_DIR + '/remote-calls', mode + '\n');
const commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const tree = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
const out = o => { console.log(JSON.stringify(o)); };
if (mode === 'green' || mode === 'tamper') {
  writeFileSync(arg('--accept-out'), JSON.stringify({ requestId: 'r1', commit, tree: mode === 'tamper' ? '0'.repeat(40) : tree }));
  out({ verdict: 'green', id: 'r1', accepted: { requestId: 'r1', commit, tree } }); process.exit(0);
}
if (mode === 'red') { out({ verdict: 'red', id: 'r2', reason: 'remote gate failed', log: '/tmp/fake-remote.log' }); process.exit(1); }
out({ verdict: 'fallback', reason: mode === 'busy' ? 'worker busy' : 'remote gate disabled (fallback-test)' }); process.exit(3);
FAKE
}
remote_train() { OPENWOP_REMOTE_GATE=1 OPENWOP_CI_CONFIG_DIR="$TMP/ociconf" run_train "$@"; }
gates_local() { [ -f "$TMP/fake/gates" ] && wc -l < "$TMP/fake/gates" | tr -d ' ' || echo 0; }

echo "▶ merge-train remote-first: green on the remote gate merges with no local gate"
setup; remote_setup
rc=$(FAKE_REMOTE=green remote_train 1 2 4)
[ "$rc" = 0 ] && ok "a remote-green train exits 0" || bad "remote green exit $rc: $(tail -4 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and its PRs landed";; *) bad "remote green did not land: $(landed)";; esac
[ "$(gates_local)" = 0 ] && ok "...without any local gate" || bad "a local gate ran after a remote green ($(gates_local))"
grep -q 'gate ran on: remote openwop-ci-gate' "$TMP/out" && ok "...and the log says where it ran" || bad "no 'gate ran on: remote' line"
common="$(cd "$TMP/repo" && cd "$(git rev-parse --git-common-dir)" && pwd)"
if find "$TMP/repo-train" -name 'train-*.json' -not -path '*/node_modules/*' | grep -q . ; then bad "an acceptance record sits INSIDE the train worktree"
elif ls "$common"/remote-gate/train-*.json >/dev/null 2>&1; then ok "...and the acceptance record lives in the git common dir, outside the train worktree"
else bad "no acceptance record in $common/remote-gate"; fi

echo "▶ merge-train remote-first: a remote red is final (no local gate, no bisection)"
setup; remote_setup
rc=$(FAKE_REMOTE=red remote_train 1 2 4)
[ "$rc" = 1 ] && ok "a remote-red train exits 1" || bad "remote red exit $rc"
[ "$(gates_local)" = 0 ] && ok "...with no local second chance (no bisection halves)" || bad "a remote red was re-gated locally ($(gates_local) gates)"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "something landed after a remote red";; *) ok "...and nothing landed";; esac
grep -q 'RED on the remote gate' "$TMP/out" && ok "...and it says the red was the remote gate's" || bad "remote red not named"

echo "▶ merge-train remote-first: a busy VM falls back to the local gate at once"
setup; remote_setup
rc=$(FAKE_REMOTE=busy remote_train 1 2 4)
[ "$rc" = 0 ] && [ "$(gates_local)" = 1 ] && ok "busy → one local gate decided, and the train landed" || bad "busy fallback: rc $rc, $(gates_local) local gates"
grep -q 'remote fallback: busy (held by' "$TMP/out" && ok "...and the log says busy, naming the holder (or that it is unknown)" || bad "busy fallback not reported: $(grep -i fallback "$TMP/out")"

echo "▶ merge-train remote-first: the disabled flag (the real-fallback drill) gates locally"
setup; remote_setup
rc=$(FAKE_REMOTE=disabled remote_train 1 2 4)
[ "$rc" = 0 ] && [ "$(gates_local)" = 1 ] && grep -q 'remote fallback: remote gate disabled' "$TMP/out" \
  && ok "a disabled VM is a fallback, and the local gate decides" || bad "disabled fallback: rc $rc, $(gates_local) local gates"

echo "▶ merge-train remote-first: an acceptance record that does not match the train refuses the merge"
setup; remote_setup
rc=$(FAKE_REMOTE=tamper remote_train 1 2 4)
[ "$rc" = 1 ] && grep -q 'does not match this train (tree)' "$TMP/out" && ok "a mismatched record refuses the merge" || bad "tampered record: rc $rc, $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "a train with a mismatched acceptance record landed";; *) ok "...and nothing landed";; esac

echo "▶ merge-train remote-first: no pinned controller is a fallback; off by default"
setup; remote_setup; rm -rf "$TMP/ociconf/install"
rc=$(FAKE_REMOTE=green remote_train 1 2 4)
[ "$rc" = 0 ] && [ "$(gates_local)" = 1 ] && grep -q 'remote fallback: no pinned controller' "$TMP/out" && ok "no pinned install → local gate" || bad "missing install: rc $rc"
setup; remote_setup
rc=$(FAKE_REMOTE=green OPENWOP_CI_CONFIG_DIR="$TMP/ociconf" run_train 1 2 4)
[ ! -e "$TMP/fake/remote-calls" ] && [ "$(gates_local)" = 1 ] && ok "without OPENWOP_REMOTE_GATE=1 the remote gate is never called" || bad "the remote gate ran while switched off"

echo "▶ merge-train, OPENWOP_TRAIN_EXPECT_HEADS (ADR 1230 D5: the drain's reviewed heads)"
setup
oid1=$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr1)
rc=$(OPENWOP_TRAIN_EXPECT_HEADS="1:0000000000000000000000000000000000000000" run_train 1 2)
[ "$rc" = 1 ] && grep -q "^merge-train: #1 head is $oid1, not the expected 0000000000000000000000000000000000000000" "$TMP/out" \
  && ok "a head that is not the expected one is refused" || bad "expected-head mismatch: rc $rc, $(tail -3 "$TMP/out")"
[ ! -e "$TMP/fake/gates" ] && ok "  ...before any gate runs" || bad "a gate ran for a refused head"
rc=$(OPENWOP_TRAIN_EXPECT_HEADS="1:$oid1" run_train 1 2)
[ "$rc" = 0 ] && ok "  ...the expected head trains and lands" || bad "matching expected head: rc $rc, $(tail -3 "$TMP/out")"

# ── ADR 0863 D9 P6: a remote-first train launched OUTSIDE the slot ───────────
# The drain no longer holds the Mac's heavy slot for a remote-first train, so on a
# fallback merge-train itself must put every heavy step in the slot as a TRAIN:
# each install through scripts/heavy.sh --class train, and the local gate with
# OPENWOP_HEAVY_CLASS=train (ci.sh re-execs under heavy.sh with it).
stub_heavy() { # stub_heavy <exit code for installs, empty = run them>
  cat > scripts/heavy.sh <<FAKE
#!/usr/bin/env bash
args=(); while [ "\$#" -gt 0 ] && [ "\$1" != -- ]; do args+=("\$1"); shift; done; shift
echo "\${args[*]}" >> "$TMP/fake/heavy-calls"
[ -z "$1" ] || exit $1
exec "\$@"
FAKE
}
echo "▶ merge-train remote-first, unslotted: a fallback puts its installs and gate in the slot as a train"
setup; remote_setup; stub_heavy ""
rc=$(FAKE_REMOTE=busy remote_train 1 2 4)
[ "$rc" = 0 ] && [ "$(gates_local)" = 1 ] && ok "busy, unslotted → one local gate, and the train landed" || bad "unslotted fallback: rc $rc, $(gates_local) local gates: $(tail -3 "$TMP/out")"
n_dep=$(grep -c -- '--class train .*-train:deps' "$TMP/fake/heavy-calls" 2>/dev/null || echo 0)
[ "$n_dep" -ge 2 ] && ok "...its installs went through heavy.sh --class train ($n_dep)" || bad "installs through the slot as a train: $n_dep ($(cat "$TMP/fake/heavy-calls" 2>/dev/null | tr '\n' ';'))"
[ "$(sort -u "$TMP/fake/gate-heavy-class" 2>/dev/null)" = train ] && ok "...and its local gate ran with OPENWOP_HEAVY_CLASS=train" || bad "gate heavy class: $(cat "$TMP/fake/gate-heavy-class" 2>/dev/null | tr '\n' ' ')"

echo "▶ merge-train: a slot that gives up on an install stops the train as the machine, not a PR"
setup; remote_setup; stub_heavy 75
rc=$(FAKE_REMOTE=busy remote_train 1 2 4)
[ "$rc" = 75 ] && grep -q 'heavy slot gave up waiting for an install' "$TMP/out" && ok "a slot give-up during an install exits 75 and says so" || bad "slot give-up: rc $rc, $(tail -3 "$TMP/out")"
[ "$(gates_local)" = 0 ] && ok "...before any gate ran" || bad "a gate ran after the slot gave up ($(gates_local))"

echo "▶ merge-train remote-first, unslotted: a red fallback re-runs its failing files alone inside the slot"
setup; remote_setup; stub_heavy ""
rc=$(FAKE_REMOTE=busy FAKE_ALWAYS_RED=1 OPENWOP_TRAIN_RED_FILES_CMD='echo backend/typescript/test/suite-only.test.ts' \
  OPENWOP_TRAIN_ISOLATE_CMD='exit 0' remote_train 1 2 4)
[ "$rc" != 0 ] && ok "a red unslotted fallback does not land (rc $rc)" || bad "a red fallback landed"
grep -q -- '--class train .*-train:isolate' "$TMP/fake/heavy-calls" 2>/dev/null \
  && ok "...and its solo re-run of the failing file went through heavy.sh --class train" \
  || bad "solo re-run outside the slot: $(tr '\n' ';' < "$TMP/fake/heavy-calls" 2>/dev/null)"

echo
echo "== merge-train bisect: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
