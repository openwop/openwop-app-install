#!/usr/bin/env bash
# merge-train.sh builds on, and lands into, the remote's DEFAULT branch
# (origin/HEAD), not a hardcoded origin/main. Book AI's default branch is
# `bookai/main`, and a train that read origin/main could not run there
# (2026-12-15; its #402 was gated by hand).
#
# A throwaway origin whose only branch is `release` (there is no `main` at all,
# so any leftover origin/main read fails), one PR against it, a fake `gh` that
# merges for real into `release`, and a fake gate. Cases:
#   - a PR that targets a different branch is refused, naming release;
#   - OPENWOP_TRAIN_BASE overrides origin/HEAD;
#   - the train builds on origin/release, gates, and lands the PR on release.
set -euo pipefail
export OPENWOP_RELEASE_BUS=off
unset OPENWOP_TRAIN_RETRY_RED TRACEGATE_TRAIN_ID TRACEGATE_TRAIN_PRS TRACEGATE_TRAIN OPENWOP_TRAIN_VERDICT_CMD OPENWOP_TRAIN_BASE
unset OPENWOP_TRAIN_ADR1229 OPENWOP_TRAIN_FLAKY OPENWOP_TRAIN_ADAPTIVE OPENWOP_TRAIN_DELTA_REGATE OPENWOP_CI_EXTRA_SERIAL_LIST
export OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off OPENWOP_TRAIN_ONE_SIDED=off
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mt-base.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }
BASE=release

setup() {
  rm -rf "$TMP/origin.git" "$TMP/repo" "$TMP/repo-train" "$TMP/repo-train.lock" "$TMP/bin" "$TMP/fake"
  G init -q --bare -b "$BASE" "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
  cd "$TMP/repo"
  G checkout -q -b "$BASE"
  mkdir -p scripts/lib backend/typescript frontend/react
  cp "$ROOT/scripts/merge-train.sh" scripts/
  [ ! -f "$ROOT/scripts/train-ready.mjs" ] || cp "$ROOT/scripts/train-ready.mjs" scripts/
  cp "$ROOT/scripts/lib/train-lock.sh" "$ROOT/scripts/lib/remote-gate-train.sh" scripts/lib/
  printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh
  echo '{}' > backend/typescript/package-lock.json
  echo '{}' > frontend/react/package-lock.json
  printf '{"version":1,"preset":"openwop"}\n' > hyvemind.json
  printf 'node_modules/\n' > .gitignore
  echo base > base.txt
  G add -A && G commit -qm base && G push -q origin "$BASE"
  G remote set-head origin "$BASE"
  G checkout -q -b pr1 "$BASE"; echo 1 > f1.txt; G add -A; G commit -qm pr1; G push -q origin pr1
  G checkout -q "$BASE"
  mkdir -p "$TMP/bin" "$TMP/fake"
  # fake gh: PR n is branch prN against $FAKE_PR_BASE; merging it merges into $FAKE_BASE for real.
  cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
if [ "$1" = api ]; then echo '[]'; exit 0; fi
n="$3"
case "$1 $2" in
  "pr view")
    if [ -f "$FAKE_DIR/merged-$n" ]; then st=MERGED; else st=OPEN; fi
    oid=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    case "$*" in
      *headRefName*) printf '%s\t%s\tpr%s\t%s\tfalse\n' "$st" "$FAKE_PR_BASE" "$n" "$oid" ;;
      *headRefOid*) printf '%s\t%s\n' "$st" "$oid" ;;
      *) echo "$st" ;;
    esac ;;
  "pr merge")
    w="$FAKE_DIR/mergewt"; rm -rf "$w"
    git clone -q -b "$FAKE_BASE" "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pr$n" "origin/pr$n"
    git -C "$w" push -q origin "$FAKE_BASE"
    touch "$FAKE_DIR/merged-$n" ;;
esac
FAKE
  cat > "$TMP/bin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci") echo "fake gate on $(git rev-parse --abbrev-ref HEAD 2>/dev/null) $(ls f*.txt 2>/dev/null | tr '\n' ' ')" >> "$FAKE_DIR/gates" ;;
esac
FAKE
  cat > "$TMP/bin/npx" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  "-y hyvemind@0.5.0 gate") npm run ci || exit $?; git rev-parse 'HEAD^{tree}' > "$FAKE_DIR/evidence-tree" ;;
  "-y hyvemind@0.5.0 evidence") [ "$(cat "$FAKE_DIR/evidence-tree")" = "$(git rev-parse 'HEAD^{tree}')" ] ;;
  "-y npm@10.9.8 ci") shift 2; exec npm "$@" ;;
  *) echo "unexpected npx invocation: $*" >&2; exit 2 ;;
esac
FAKE
  chmod +x "$TMP/bin/gh" "$TMP/bin/npm" "$TMP/bin/npx"
}

run_train() {
  ( cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" \
      FAKE_BASE="$BASE" FAKE_PR_BASE="${PR_BASE:-$BASE}" RELEASE_FREEZE_REPO=fixture/repo \
      OPENWOP_TRAIN_DIR="$TMP/repo-train" bash scripts/merge-train.sh "$@" > "$TMP/out" 2>&1; echo $? )
}

echo "▶ merge-train builds on and lands into origin/HEAD, not a hardcoded main"
setup
git --git-dir="$TMP/origin.git" rev-parse -q --verify refs/heads/main >/dev/null && bad "fixture has a main branch" || ok "the origin has no main branch (only $BASE)"
[ "$(git -C "$TMP/repo" symbolic-ref --short refs/remotes/origin/HEAD)" = "origin/$BASE" ] && ok "origin/HEAD is origin/$BASE" || bad "origin/HEAD is not origin/$BASE"

rc=$(PR_BASE=other run_train 1)
[ "$rc" != 0 ] && grep -q "targets 'other', not $BASE" "$TMP/out" && ok "a PR against another branch is refused, naming $BASE" || bad "wrong-base PR: rc $rc, $(tail -3 "$TMP/out")"

# No origin/HEAD at all (most fixtures, and a bare clone of an empty repo): the base is main.
git -C "$TMP/repo" remote set-head origin -d
rc=$(run_train 1)
[ "$rc" != 0 ] && grep -q "targets '$BASE', not main" "$TMP/out" && ok "with no origin/HEAD the base falls back to main (and the script does not die under set -e)" || bad "no origin/HEAD: rc $rc, $(tail -3 "$TMP/out")"
git -C "$TMP/repo" remote set-head origin "$BASE"

# Before the landing run below: once #1 has merged, it is refused as MERGED first.
rc=$(OPENWOP_TRAIN_BASE=elsewhere run_train 1)
[ "$rc" != 0 ] && grep -q "targets '$BASE', not elsewhere" "$TMP/out" && ok "OPENWOP_TRAIN_BASE overrides origin/HEAD" || bad "override: rc $rc, $(tail -3 "$TMP/out")"

rc=$(run_train 1)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "train exit $rc: $(tail -5 "$TMP/out")"
grep -q "fake gate on" "$TMP/fake/gates" 2>/dev/null && ok "the gate ran" || bad "no gate ran"
git -C "$TMP/repo" fetch -q origin
git -C "$TMP/repo" ls-tree --name-only "origin/$BASE" | grep -qx f1.txt && ok "#1 landed on $BASE" || bad "#1 did not land on $BASE: $(git -C "$TMP/repo" ls-tree --name-only "origin/$BASE" | tr '\n' ' ')"
grep -q 'its tree is the tree that was gated' "$TMP/out" && ok "the landed tree is the gated tree" || bad "tree check line missing: $(tail -4 "$TMP/out")"
grep -q 'origin/main' "$TMP/out" && bad "the log names origin/main: $(grep -m1 origin/main "$TMP/out")" || ok "the log never names origin/main"

echo
echo "merge-train base: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
