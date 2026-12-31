#!/usr/bin/env bash
# ADR 1199 — behaviour test for merge-train.sh's train-time version allocation.
#
# A throwaway origin whose repo ships a fixture allocator hook
# (scripts/train-allocate-versions.sh): one pack, packs/p/, with a `version`
# file, and a derived pins.txt that must name the same version. PRs change the
# pack and leave its version alone. A fake `gh` merges for real into the
# throwaway origin, as GitHub does: in the bare repository, where the repo's
# in-tree .gitattributes (merge=union) are not applied, and reports a PR MERGED
# once its head is on main (as GitHub does for a pushed merge). A fake `npm run ci` records the tree it gated and is
# red when BREAK is in the tree or pins.txt disagrees with the pack.
#
# What must hold: both PRs land, each under its own version; main's tree is the
# tree that was gated; a car the hook did not touch still lands through
# `gh pr merge`; a car that merged cleanly only under the repo's merge=union is
# landed by the train, by tree, not refused by GitHub after the gate; a moved
# main, a moved head or a failing hook lands nothing
# ungated; without the hook (or with OPENWOP_TRAIN_ALLOCATE=off) nothing changes.
#
# MT_UNDER_TEST=<path> runs the cases against another copy of merge-train.sh
# (the sabotage runs in ADR 1199 use it); VB_UNDER_TEST does the same for
# check-pack-version-bump.mjs, SETTLE_UNDER_TEST for settle-import-allowlist.mjs.
set -euo pipefail
export OPENWOP_RELEASE_BUS=off
# Run from inside a train gate, these must not inherit its strict mode or switches.
unset OPENWOP_TRAIN_GATE OPENWOP_TRAIN_ALLOCATE OPENWOP_TRAIN_LOCK OPENWOP_REMOTE_GATE
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MT="${MT_UNDER_TEST:-$ROOT/scripts/merge-train.sh}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mt-alloc.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }

# setup [hook=1] [digest=0] — origin with main and branches pr1..pr11 (digest=1
# adds the derived digest.txt to main):
#   pr1 adds packs/p/a.txt   pr2 adds packs/p/b.txt   pr3 adds f3.txt (no pack)
#   pr4 adds packs/p/c.txt and BREAK                  pr5 adds packs/p/FAIL (the hook refuses)
#   pr6 and pr7 each add a pack file AND bump the version to 1.1.0 themselves (the old way)
#   pr8 and pr9 each add a pack file and rewrite digest.txt (they conflict on it)
#   pr10 and pr11 each rewrite packs/p/base.txt differently (a real conflict)
#   pr12 and pr13 conflict only in notes.lock (derived; nothing to allocate)
#   pr14 and pr15 each append a line to union.txt (merge=union in .gitattributes:
#      clean in the train's worktree, a conflict in GitHub's merge)
setup() {
  cd "$TMP"
  rm -rf "$TMP/origin.git" "$TMP/repo" "$TMP/repo-train" "$TMP/repo-train.lock" "$TMP/bin" "$TMP/fake" "$TMP"/orig-pr*
  G init -q --bare -b main "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
  cd "$TMP/repo"
  mkdir -p scripts/lib backend/typescript frontend/react packs/p
  cp "$MT" scripts/merge-train.sh
  cp "$ROOT/scripts/lib/train-lock.sh" "$ROOT/scripts/lib/remote-gate-train.sh" scripts/lib/
  printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh
  if [ "${1:-1}" = 1 ]; then
    cat > scripts/train-allocate-versions.sh <<'HOOK'
#!/usr/bin/env bash
# Fixture allocator: a car that changed packs/p without moving packs/p/version
# past the train so far gets the next minor, and pins.txt follows it.
# digest.txt (a hash of the pack's .txt files) is derived too: a merge conflict
# in it or in pins.txt is resolved here; any other conflict is the author's.
set -euo pipefail
case "$1" in
  resolve)
    for f in $(git diff --name-only --diff-filter=U); do
      case "$f" in
        digest.txt|pins.txt|notes.lock) git checkout -q --ours -- "$f"; git add "$f"; echo "resolved $f (derived)" ;;
        *) echo "fixture hook: a real conflict in $f" >&2; exit 1 ;;
      esac
    done
    exit 0 ;;
  allocate) ;;
  *) exit 2 ;;
esac
before="$2"
[ ! -f packs/p/FAIL ] || { echo "fixture hook: refusing (packs/p/FAIL)" >&2; exit 1; }
git diff --quiet "$before" HEAD -- packs/p ':!packs/p/version' && exit 0
[ ! -f digest.txt ] || cat packs/p/*.txt | shasum | cut -c1-12 > digest.txt
was="$(git show "$before:packs/p/version")"; now="$(cat packs/p/version)"
top="$(printf '%s\n%s\n' "$was" "$now" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)"
[ "$now" != "$was" ] && [ "$top" = "$now" ] && exit 0
IFS=. read -r a b _ <<< "$was"
next="$a.$((b + 1)).0"
echo "$next" > packs/p/version
echo "p $next" > pins.txt
echo "packs/p: $was -> $next"
HOOK
  fi
  echo '{}' > backend/typescript/package-lock.json
  echo '{}' > frontend/react/package-lock.json
  printf 'node_modules/\n' > .gitignore
  echo 1.0.0 > packs/p/version
  echo 'p 1.0.0' > pins.txt
  echo base > packs/p/base.txt
  echo 'union.txt merge=union' > .gitattributes
  echo first > union.txt
  [ "${2:-0}" = 0 ] || cat packs/p/*.txt | shasum | cut -c1-12 > digest.txt
  G add -A && G commit -qm base && G push -q origin main
  local n
  for n in ${SETUP_PRS-1 2 3 4 5 6 7 8 9 10 11 12 13 14 15}; do
    G checkout -q -b "pr$n" main
    case "$n" in
      1) echo a > packs/p/a.txt ;;
      2) echo b > packs/p/b.txt ;;
      3) echo 3 > f3.txt ;;
      4) echo c > packs/p/c.txt; echo boom > BREAK ;;
      5) echo x > packs/p/FAIL ;;
      6|7) echo "$n" > "packs/p/old$n.txt"; echo 1.1.0 > packs/p/version; echo 'p 1.1.0' > pins.txt ;;
      8|9) echo "$n" > "packs/p/d$n.txt"; cat packs/p/*.txt | shasum | cut -c1-12 > digest.txt ;;
      10|11) echo "$n" > packs/p/base.txt ;;
      12|13) echo "$n" > notes.lock; echo "$n" > "f$n.txt" ;;
      14|15) echo "line $n" >> union.txt ;;
    esac
    G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
    G rev-parse HEAD > "$TMP/orig-pr$n"
  done
  G checkout -q main
  mkdir -p "$TMP/bin" "$TMP/fake"
  cat > "$TMP/bin/peer-push" <<'FAKE'
#!/usr/bin/env bash
# A peer lands a commit on main.
set -e
w="$FAKE_DIR/peer-$RANDOM"
git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
echo peer > "$w/peer.txt"
git -C "$w" add peer.txt
git -C "$w" -c user.email=t@t -c user.name=t commit -qm 'peer lands on main'
git -C "$w" push -q origin main
FAKE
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
  # break-fetch: from now on the train's repo cannot fetch origin (GitHub unreachable).
  cat > "$TMP/bin/break-fetch" <<'FAKE'
#!/usr/bin/env bash
git -C "$FAKE_DIR/../repo" remote set-url origin "$FAKE_DIR/no-such-origin.git"
touch "$FAKE_DIR/fetch-broken"
FAKE
  # fake gh: PR n is branch prN. MERGED once its head is on main, whoever put it there.
  cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
[ "$1" != api ] || { echo '[]'; exit 0; }
n="$3"
case "$1 $2" in
  "pr view")
    # The Nth head re-check (state,headRefOid) can first land a peer commit on
    # main, or advance this PR's head.
    if [[ "$*" = *headRefOid* && "$*" != *headRefName* ]]; then
      c=$(( $(cat "$FAKE_DIR/head-views" 2>/dev/null || echo 0) + 1 )); echo "$c" > "$FAKE_DIR/head-views"
      [ "${FAKE_PEER_PUSH_AT_HEAD_VIEW:-0}" != "$c" ] || peer-push
      [ "${FAKE_MOVE_HEAD_AT_HEAD_VIEW:-0}" != "$c" ] || move-head "$n"
    fi
    oid=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    if git --git-dir="$FAKE_ORIGIN" merge-base --is-ancestor "$oid" refs/heads/main; then st=MERGED; else st=OPEN; fi
    case "$*" in
      *headRefName*) printf '%s\tmain\tpr%s\t%s\tfalse\n' "$st" "$n" "$oid" ;;
      *state,headRefOid*) printf '%s\t%s\n' "$st" "$oid" ;;
      *headRefOid*) echo "$oid" ;;
      *) echo "$st" ;;
    esac
    # ...or advance it right AFTER answering: the answer is then stale (a race).
    if [[ "$*" = *state,headRefOid* ]] && [ "${FAKE_MOVE_HEAD_AFTER_HEAD_VIEW:-0}" = "$c" ]; then move-head "$n"; fi ;;
  "pr merge")
    echo "$n" >> "$FAKE_DIR/merge-requests"
    [ "${FAKE_MOVE_HEAD_AT_MERGE:-0}" != "$n" ] || move-head "$n"
    # A stale "has merge conflicts" verdict, held on the PR's original head
    # (GitHub recomputes it on a push), for the first N requests: n:N.
    if [ "${FAKE_REFUSE_MERGE%%:*}" = "$n" ] && [ "$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")" = "$(cat "$FAKE_DIR/../orig-pr$n")" ]; then
      r=$(( $(cat "$FAKE_DIR/refusals-$n" 2>/dev/null || echo 0) + 1 )); echo "$r" > "$FAKE_DIR/refusals-$n"
      if [ "$r" -le "${FAKE_REFUSE_MERGE#*:}" ]; then
        # ...and, once, a peer lands a change on main that really conflicts with it.
        if [ "${FAKE_PEER_CONFLICT:-0}" = "$n" ] && [ ! -f "$FAKE_DIR/peer-conflict" ]; then
          w="$FAKE_DIR/peer-conflict-wt"; git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
          echo peer > "$w/f$n.txt"; git -C "$w" add "f$n.txt"
          git -C "$w" -c user.email=t@t -c user.name=t commit -qm "peer adds its own f$n.txt"
          git -C "$w" push -q origin main; touch "$FAKE_DIR/peer-conflict"
        fi
        # ...or, once, the train's next fetch of origin starts failing.
        if [ "${FAKE_BREAK_FETCH_AT_REFUSAL:-0}" = "$n" ]; then break-fetch; fi
        # ...or, once, a peer lands a change on main that does NOT conflict with it.
        if [ "${FAKE_PEER_PUSH_AT_REFUSAL:-0}" = "$n" ] && [ ! -f "$FAKE_DIR/peer-at-refusal" ]; then
          peer-push; touch "$FAKE_DIR/peer-at-refusal"
        fi
        echo 'GraphQL: Pull Request has merge conflicts (mergePullRequest)' >&2; exit 1
      fi
    fi
    expected=""; shift 3
    while [ "$#" -gt 0 ]; do case "$1" in --match-head-commit) expected="$2"; shift 2 ;; *) shift ;; esac; done
    [ -z "$expected" ] || [ "$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")" = "$expected" ] || { echo 'API refused: head changed' >&2; exit 1; }
    # GitHub's merge: in the bare repository, so in-tree .gitattributes are not applied.
    g() { ( cd "$FAKE_ORIGIN" && git --git-dir="$FAKE_ORIGIN" -c user.email=t@t -c user.name=t "$@" ); }
    tree=$(g merge-tree --write-tree refs/heads/main "refs/heads/pr$n") || { echo 'API refused: conflict' >&2; exit 1; }
    c=$(g commit-tree "$tree" -p refs/heads/main -p "refs/heads/pr$n" -m "Merge pr$n")
    g update-ref refs/heads/main "$c"
    [ "${FAKE_PEER_PUSH_AFTER_MERGE:-0}" != "$n" ] || peer-push ;;
esac
FAKE
  # fake npm/npx: `npm run ci` records the gated tree; red on BREAK or on pins.txt disagreeing.
  cat > "$TMP/bin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci")
    git rev-parse 'HEAD^{tree}' >> "$FAKE_DIR/gated-trees"
    echo "${OPENWOP_TRAIN_GATE:-unset}" >> "$FAKE_DIR/gate-env"
    [ ! -f BREAK ] || exit 1
    [ "$(cat pins.txt)" = "p $(cat packs/p/version)" ] || { echo "pins.txt disagrees" >&2; exit 1; }
    [ ! -f digest.txt ] || [ "$(cat digest.txt)" = "$(cat packs/p/*.txt | shasum | cut -c1-12)" ] || { echo "digest.txt disagrees" >&2; exit 1; }
    [ "${FAKE_MOVE_HEAD_DURING_GATE:-0}" = 0 ] || move-head "$FAKE_MOVE_HEAD_DURING_GATE" ;;
esac
FAKE
  printf '#!/usr/bin/env bash\ncase "$*" in "-y npm@10.9.8 ci") shift 2; exec npm "$@" ;; *) echo "unexpected npx: $*" >&2; exit 2 ;; esac\n' > "$TMP/bin/npx"
  # fake sleep: with FAKE_PEER_PUSH_AT_SLEEP=1, a peer lands on main during the
  # FIRST sleep of the run (the train's retry wait), then it really sleeps.
  cat > "$TMP/bin/sleep" <<'FAKE'
#!/usr/bin/env bash
if [ "${FAKE_PEER_PUSH_AT_SLEEP:-0}" = 1 ] && [ ! -f "$FAKE_DIR/peer-at-sleep" ]; then
  touch "$FAKE_DIR/peer-at-sleep"; peer-push
fi
if [ "${FAKE_BREAK_FETCH_AT_SLEEP:-0}" = 1 ]; then break-fetch; fi
exec /bin/sleep "$@"
FAKE
  chmod +x "$TMP/bin/"*
}

run_train() {
  ( cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" \
      OPENWOP_TRAIN_DIR="$TMP/repo-train" OPENWOP_TRAIN_MERGE_RETRY_S=0 bash scripts/merge-train.sh "$@" > "$TMP/out" 2>&1; echo $? )
}
main_ref() { git --git-dir="$TMP/origin.git" rev-parse refs/heads/main; }
on_main() { git --git-dir="$TMP/origin.git" show "refs/heads/main:$1" 2>/dev/null; }
has_on_main() { git --git-dir="$TMP/origin.git" cat-file -e "refs/heads/main:$1" 2>/dev/null; }
# The pack version at each first-parent commit of main since the base, oldest first.
versions_landed() { local c; for c in $(git --git-dir="$TMP/origin.git" rev-list --first-parent --reverse refs/heads/main | tail -n +2); do git --git-dir="$TMP/origin.git" show "$c:packs/p/version"; done | tr '\n' ' '; }
merged() { [ "$(cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" gh pr view "$1" --json state --jq .state)" = MERGED ]; }
gh_merged() { grep -qx "$1" "$TMP/fake/merge-requests" 2>/dev/null; }
# updated <n> — the train pushed an update onto prN's gated head (and did not replace it).
updated() { local now; now="$(git --git-dir="$TMP/origin.git" rev-parse "refs/heads/pr$1")"; [ "$now" != "$(cat "$TMP/orig-pr$1")" ] && git --git-dir="$TMP/origin.git" merge-base --is-ancestor "$(cat "$TMP/orig-pr$1")" "$now"; }
gated_is_main() { [ "$(tail -1 "$TMP/fake/gated-trees")" = "$(git --git-dir="$TMP/origin.git" rev-parse 'refs/heads/main^{tree}')" ]; }

echo "▶ merge-train allocation: two PRs change one pack and leave its version alone"
setup
rc=$(run_train 1 2)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
merged 1 && merged 2 && ok "both PRs are MERGED" || bad "a PR is not merged"
has_on_main packs/p/a.txt && has_on_main packs/p/b.txt && ok "both changes are on main" || bad "a change is missing from main"
[ "$(versions_landed)" = "1.1.0 1.2.0 " ] && ok "each landed under its own version (1.1.0, then 1.2.0)" || bad "versions on main: $(versions_landed)"
[ "$(on_main pins.txt)" = "p 1.2.0" ] && ok "the derived file follows the version" || bad "pins.txt on main: $(on_main pins.txt)"
gated_is_main && ok "main's tree is the tree that was gated" || bad "main's tree is not the gated tree"
grep -q 'its tree is the tree that was gated' "$TMP/out" && ok "...and the train's own tree check says so" || bad "the train's tree check did not pass"
[ "$(wc -l < "$TMP/fake/gated-trees" | tr -d ' ')" = 1 ] && ok "in one gate" || bad "in $(wc -l < "$TMP/fake/gated-trees") gates"
[ "$(cat "$TMP/fake/gate-env")" = 1 ] && ok "the gate runs with OPENWOP_TRAIN_GATE=1 (strict version checks)" || bad "gate env: $(cat "$TMP/fake/gate-env")"
[ "$(cat "$TMP/fake/merge-requests" 2>/dev/null | tr '\n' ' ')" = "1 2 " ] && ok "both landed through gh pr merge (GitHub is the only writer to main)" || bad "merge requests: $(cat "$TMP/fake/merge-requests" 2>/dev/null)"
updated 1 && updated 2 && ok "each PR branch got the train's update on top of its gated head (no force)" || bad "a PR branch was not updated, or was replaced"
u2="$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr2)"
[ "$(git --git-dir="$TMP/origin.git" rev-parse "$u2^1")" = "$(cat "$TMP/orig-pr2")" ] && [ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/main^2)" = "$u2" ] \
  && ok "#2's update is a merge of its gated head and main, and it is what GitHub merged" || bad "the update's parents are wrong"
[ "$(git --git-dir="$TMP/origin.git" rev-parse "$u2^{tree}")" = "$(git --git-dir="$TMP/origin.git" rev-parse 'refs/heads/main^{tree}')" ] \
  && ok "the update's tree is main's tree after the merge (conflict-free, nothing added)" || bad "GitHub's merge changed the update's tree"

echo "▶ merge-train allocation: a car the hook leaves alone still lands through gh pr merge"
setup
rc=$(run_train 1 3 2)
[ "$rc" = 0 ] && ok "a mixed train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
[ "$(cat "$TMP/fake/merge-requests" 2>/dev/null | tr '\n' ' ')" = "1 3 2 " ] && ! updated 3 && updated 1 && updated 2 \
  && ok "all three through gh pr merge, in order; only #1 and #2's branches were updated" || bad "merge requests: $(cat "$TMP/fake/merge-requests" 2>/dev/null)"
[ "$(versions_landed)" = "1.1.0 1.1.0 1.2.0 " ] && ok "versions: #1 1.1.0, #3 unchanged, #2 1.2.0" || bad "versions on main: $(versions_landed)"
gated_is_main && ok "main's tree is the gated tree" || bad "main's tree is not the gated tree"

echo "▶ merge-train allocation: two PRs that bumped to the same version themselves (the old way)"
setup
rc=$(run_train 6 7)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
[ "$(versions_landed)" = "1.1.0 1.2.0 " ] && ok "the first keeps its 1.1.0, the second is moved to 1.2.0" || bad "versions on main: $(versions_landed)"
! updated 6 && updated 7 && ok "#6 needed nothing; #7's branch got the allocation" || bad "updates: 6 $(updated 6 && echo yes), 7 $(updated 7 && echo yes)"
gated_is_main && ok "main's tree is the gated tree" || bad "main's tree is not the gated tree"

echo "▶ merge-train allocation: two PRs that conflict only in a derived file (the hook resolves it)"
setup 1 1
rc=$(run_train 8 9)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
grep -q 'resolved digest.txt (derived)' "$TMP/out" && ok "the hook resolved the digest conflict" || bad "no resolve: $(grep -i conflict "$TMP/out" | head -3)"
merged 8 && merged 9 && has_on_main packs/p/d8.txt && has_on_main packs/p/d9.txt && ok "both landed" || bad "not both landed"
[ "$(on_main digest.txt)" = "$(git --git-dir="$TMP/origin.git" show refs/heads/main:packs/p/base.txt refs/heads/main:packs/p/d8.txt refs/heads/main:packs/p/d9.txt | shasum | cut -c1-12)" ] \
  && ok "the digest on main is regenerated, not either side's" || bad "digest on main: $(on_main digest.txt)"
[ "$(versions_landed)" = "1.1.0 1.2.0 " ] && ok "with distinct versions" || bad "versions on main: $(versions_landed)"
gated_is_main && ok "main's tree is the gated tree" || bad "main's tree is not the gated tree"
updated 9 && gh_merged 9 && ok "#9's branch got the resolved, allocated tree, then gh pr merge landed it" || bad "#9 was not landed through its updated branch"

echo "▶ merge-train allocation: a car whose merge was resolved, with nothing to allocate, is still landed by the train"
setup
rc=$(run_train 12 13)
[ "$rc" = 0 ] && merged 12 && merged 13 && ok "both land" || bad "exit $rc: $(tail -4 "$TMP/out")"
! updated 12 && updated 13 && ok "#13 (resolved) was landed through its updated branch; GitHub would refuse its own conflict" || bad "updates wrong for #12/#13"
gated_is_main && ok "main's tree is the gated tree" || bad "main's tree is not the gated tree"

echo "▶ merge-train landing: cars that merge cleanly only under merge=union land by tree"
setup
rc=$(run_train 14 15)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
grep -q '#15  merged cleanly only under the repo' "$TMP/out" && ok "...and says #15 lands by tree, since GitHub's merge would differ" || bad "no parity note: $(grep -E '#1[45]' "$TMP/out" | head -4)"
[ "$(on_main union.txt | tr '\n' ' ')" = "first line 14 line 15 " ] && ok "main has both lines" || bad "union.txt on main: $(on_main union.txt | tr '\n' ' ')"
[ "$(git --git-dir="$TMP/origin.git" rev-parse 'refs/heads/main^{tree}')" = "$(tail -1 "$TMP/fake/gated-trees")" ] && ok "main's tree is the gated tree" || bad "main's tree is not the gated tree"
git --git-dir="$TMP/origin.git" log -1 --format=%s refs/heads/pr15 | grep -q '^Merge main into pr15' && ok "#15 landed through the gated commit pushed to its branch" || bad "pr15 head: $(git --git-dir="$TMP/origin.git" log -1 --format=%s refs/heads/pr15)"
[ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr14)" = "$(cat "$TMP/orig-pr14")" ] && ok "#14, which GitHub merges alike, landed as it stood" || bad "pr14 was rewritten"

echo "▶ merge-train landing: GitHub refuses a clean car once (a stale mergeable verdict); the retry lands it"
setup
rc=$(FAKE_REFUSE_MERGE=3:1 run_train 3)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
grep -q 'GitHub refused the merge (GraphQL: Pull Request has merge conflicts' "$TMP/out" && ok "...and shows GitHub's refusal, with git's clean merge, before asking again" || bad "no retry note: $(grep -F '#3' "$TMP/out" | head -3)"
has_on_main f3.txt && [ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr3)" = "$(cat "$TMP/orig-pr3")" ] && ok "#3 landed as it stood" || bad "pr3 not landed as it stood"

echo "▶ merge-train landing: T12e — a resolved car, then a clean car GitHub keeps refusing, both land by tree"
setup
rc=$(FAKE_REFUSE_MERGE=3:99 run_train 12 13 3)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
grep -q '#3  still refused after 3 retries though git merges it cleanly; landing it by its gated tree' "$TMP/out" && ok "...and says #3 lands by its gated tree after 3 retries" || bad "no fallback note: $(grep -F '#3' "$TMP/out" | head -4)"
has_on_main f3.txt && has_on_main f12.txt && has_on_main f13.txt && ok "all three cars are on main" || bad "missing cars on main"
[ "$(git --git-dir="$TMP/origin.git" rev-parse 'refs/heads/main^{tree}')" = "$(tail -1 "$TMP/fake/gated-trees")" ] && ok "main's tree is the gated tree" || bad "main's tree is not the gated tree"
git --git-dir="$TMP/origin.git" log -1 --format=%s refs/heads/pr3 | grep -q '^Merge main into pr3' && ok "#3 landed through the gated commit pushed to its branch" || bad "pr3 head: $(git --git-dir="$TMP/origin.git" log -1 --format=%s refs/heads/pr3)"
[ "$(cat "$TMP/fake/refusals-3")" = 4 ] && ok "GitHub was asked 4 times at the gated head (1 + 3 retries), then once at the update" || bad "refusals: $(cat "$TMP/fake/refusals-3" 2>/dev/null)"

echo "▶ merge-train landing: a refusal with a real conflict on main stops the train, landing nothing by tree"
setup
rc=$(FAKE_REFUSE_MERGE=3:99 FAKE_PEER_CONFLICT=3 run_train 3)
[ "$rc" != 0 ] && ok "the train stops (exit $rc)" || bad "exit 0"
grep -q 'git also finds a conflict between main' "$TMP/out" && ok "...and says git finds the conflict too" || bad "no conflict note: $(tail -4 "$TMP/out")"
[ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr3)" = "$(cat "$TMP/orig-pr3")" ] && ok "#3's branch is untouched" || bad "pr3 was rewritten"

echo "▶ merge-train landing: a refusal, then a peer lands a NON-conflicting change; no retry (GitHub would accept it), the car stays off main"
setup
rc=$(FAKE_REFUSE_MERGE=3:1 FAKE_PEER_PUSH_AT_REFUSAL=3 run_train 3)
[ "$rc" != 0 ] && ok "the train stops (exit $rc)" || bad "exit 0"
grep -q '#3 was refused, and main moved since the train expected it' "$TMP/out" && ok "...and says main moved since the train expected it" || bad "no moved-main note: $(tail -4 "$TMP/out")"
has_on_main peer.txt && ok "the peer's change is on main" || bad "the peer's change is not on main"
has_on_main f3.txt && bad "#3 reached main onto a tree nobody gated" || ok "#3 never reached main"
[ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr3)" = "$(cat "$TMP/orig-pr3")" ] && ok "#3's branch is untouched" || bad "pr3 was rewritten"
[ "$(cat "$TMP/fake/refusals-3")" = 1 ] && ok "GitHub was asked once: no retry onto the moved main" || bad "refusals: $(cat "$TMP/fake/refusals-3" 2>/dev/null)"

echo "▶ merge-train landing: the same, after two cars landed (the expected main advances car by car)"
setup
rc=$(FAKE_REFUSE_MERGE=3:1 FAKE_PEER_PUSH_AT_REFUSAL=3 run_train 12 13 3)
[ "$rc" != 0 ] && ok "the train stops (exit $rc)" || bad "exit 0"
grep -q '#3 was refused, and main moved since the train expected it' "$TMP/out" && ok "...and says main moved since the train expected it" || bad "no moved-main note: $(tail -4 "$TMP/out")"
has_on_main f12.txt && has_on_main f13.txt && ok "#12 and #13 landed before it" || bad "#12/#13 not on main"
has_on_main f3.txt && bad "#3 reached main onto a tree nobody gated" || ok "#3 never reached main"
[ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr3)" = "$(cat "$TMP/orig-pr3")" ] && ok "#3's branch is untouched" || bad "pr3 was rewritten"

echo "▶ merge-train landing: a refusal, then a peer lands a NON-conflicting change DURING the retry wait; the train stops before asking again"
setup
rc=$(FAKE_REFUSE_MERGE=3:1 FAKE_PEER_PUSH_AT_SLEEP=1 run_train 3)
[ "$rc" != 0 ] && ok "the train stops (exit $rc)" || bad "exit 0"
[ -f "$TMP/fake/peer-at-sleep" ] && ok "the peer landed during the train's wait (after the first refusal was checked)" || bad "the fake sleep never ran: $(tail -4 "$TMP/out")"
grep -q 'main moved since the train expected it .*seen after the wait, before retry 1' "$TMP/out" && ok "...and says main moved during the wait, before the retry" || bad "no post-wait note: $(tail -4 "$TMP/out")"
has_on_main peer.txt && ok "the peer's change is on main" || bad "the peer's change is not on main"
has_on_main f3.txt && bad "#3 reached main onto a tree nobody gated" || ok "#3 never reached main"
[ "$(grep -cx 3 "$TMP/fake/merge-requests")" = 1 ] && ok "GitHub was asked once: no retry onto the moved main" || bad "merge requests for #3: $(grep -cx 3 "$TMP/fake/merge-requests")"
[ "$(git --git-dir="$TMP/origin.git" rev-parse refs/heads/pr3)" = "$(cat "$TMP/orig-pr3")" ] && ok "#3's branch is untouched" || bad "pr3 was rewritten"

echo "▶ merge-train landing: a refusal, then origin cannot be fetched during the wait; a stale main is not a pass"
setup
rc=$(FAKE_REFUSE_MERGE=3:1 FAKE_BREAK_FETCH_AT_SLEEP=1 run_train 3)
[ "$rc" != 0 ] && ok "the train stops (exit $rc)" || bad "exit 0"
[ -f "$TMP/fake/fetch-broken" ] && ok "the fetch broke during the train's wait" || bad "the fake sleep never broke the fetch: $(tail -4 "$TMP/out")"
grep -q 'could not fetch origin to re-check main (after the wait, before retry 1)' "$TMP/out" && ok "...and says it could not re-check main" || bad "no fetch-failure note: $(tail -4 "$TMP/out")"
has_on_main f3.txt && bad "#3 landed on a main the train could not see" || ok "#3 never reached main"
[ "$(grep -cx 3 "$TMP/fake/merge-requests")" = 1 ] && ok "GitHub was asked once: no retry on a stale read" || bad "merge requests for #3: $(grep -cx 3 "$TMP/fake/merge-requests")"

echo "▶ merge-train landing: a refusal, and origin cannot be fetched right after it"
setup
rc=$(FAKE_REFUSE_MERGE=3:1 FAKE_BREAK_FETCH_AT_REFUSAL=3 run_train 3)
[ "$rc" != 0 ] && ok "the train stops (exit $rc)" || bad "exit 0"
grep -q 'could not fetch origin to re-check main (right after the refusal)' "$TMP/out" && ok "...and says it could not re-check main" || bad "no fetch-failure note: $(tail -4 "$TMP/out")"
has_on_main f3.txt && bad "#3 landed on a main the train could not see" || ok "#3 never reached main"
[ "$(grep -cx 3 "$TMP/fake/merge-requests")" = 1 ] && ok "GitHub was asked once" || bad "merge requests for #3: $(grep -cx 3 "$TMP/fake/merge-requests")"

echo "▶ merge-train allocation: a real conflict is not the hook's to resolve"
setup
rc=$(run_train --dry-run 10 11)
[ "$rc" = 1 ] && grep -q 'a real conflict in packs/p/base.txt' "$TMP/out" && grep -q '#11 did not merge onto main.*CONFLICT' "$TMP/out" \
  && ok "the train stops as before, naming the conflict" || bad "exit $rc: $(tail -4 "$TMP/out")"
[ -z "$(git -C "$TMP/repo-train" status --porcelain)" ] && ok "and leaves the train worktree clean" || bad "train worktree dirty: $(git -C "$TMP/repo-train" status --porcelain | head -3)"

echo "▶ merge-train allocation: a red car is bisected out; the others keep distinct versions"
setup
rc=$(run_train 1 4 2)
[ "$rc" = 1 ] && grep -q 'RED, left open: #4$' "$TMP/out" && ok "#4 is named and left open" || bad "exit $rc: $(tail -4 "$TMP/out")"
merged 1 && merged 2 && ! merged 4 && ok "#1 and #2 landed, #4 did not" || bad "wrong PRs landed"
[ "$(versions_landed)" = "1.1.0 1.2.0 " ] && ok "versions on main: 1.1.0, 1.2.0" || bad "versions on main: $(versions_landed)"
has_on_main BREAK && bad "the red car's BREAK reached main" || ok "the red car's change never reached main"
grep -q 'is NOT the gated tree' "$TMP/out" && bad "a bisected merge landed an ungated tree" || ok "every half landed its gated tree"

echo "▶ merge-train allocation: main moves between two landings"
setup
rc=$(FAKE_PEER_PUSH_AFTER_MERGE=3 run_train 3 1)
[ "$rc" = 1 ] && ok "the train stops (exit 1)" || bad "exit $rc"
grep -q "main's tree before #1 .* is not the train's tree before it" "$TMP/out" && ok "it says main is not what #1 was gated on" || bad "no tree message: $(tail -3 "$TMP/out")"
merged 3 && ! merged 1 && ok "#3 (before the move) is merged, #1 is not" || bad "wrong merge state"
has_on_main peer.txt && ok "the peer's commit is still on main (nothing overwrote it)" || bad "the peer's commit was lost"
has_on_main packs/p/a.txt && bad "#1 landed on a main it was not gated on" || ok "#1 never reached main"

echo "▶ merge-train allocation: main moves between the tree check and the merge"
setup
# head views: #1 in the pre-merge recheck, then #1 again in land_allocated (after its tree check).
rc=$(FAKE_PEER_PUSH_AT_HEAD_VIEW=2 run_train 1)
[ "$rc" = 1 ] && grep -q "main's tree is NOT the gated tree after it" "$TMP/out" && ok "the train notices main is not the gated tree after #1 and stops" || bad "exit $rc: $(tail -3 "$TMP/out")"
has_on_main peer.txt && ok "the peer's commit survives (GitHub merged; nothing was pushed to main)" || bad "the peer's commit was lost"

echo "▶ merge-train allocation: the author pushes between the head check and the train's push"
setup
rc=$(FAKE_MOVE_HEAD_AFTER_HEAD_VIEW=2 run_train 1)
[ "$rc" = 1 ] && grep -q "allocation to pr1 was refused" "$TMP/out" && ok "git refuses the train's push (no force) and the train stops" || bad "exit $rc: $(tail -3 "$TMP/out")"
git --git-dir="$TMP/origin.git" cat-file -e refs/heads/pr1:head-moved-1.txt 2>/dev/null && ok "the author's commit is still the branch head" || bad "the author's commit was overwritten"
merged 1 && bad "#1 landed" || ok "#1 is not merged"
[ "$(versions_landed)" = "" ] && ok "main is unchanged" || bad "main moved: $(versions_landed)"

echo "▶ merge-train allocation: a branch that moves between the train's push and the merge is refused"
setup
rc=$(FAKE_MOVE_HEAD_AT_MERGE=1 run_train 1)
[ "$rc" = 1 ] && grep -q '#1 is OPEN after merge' "$TMP/out" && ok "--match-head-commit refuses the merge and the train stops" || bad "exit $rc: $(tail -3 "$TMP/out")"
merged 1 && bad "#1 landed" || ok "#1 is not merged"
[ "$(versions_landed)" = "" ] && ok "main is unchanged" || bad "main moved: $(versions_landed)"

echo "▶ merge-train allocation: a head that moves after the first re-check is caught before the push"
setup
rc=$(FAKE_MOVE_HEAD_AT_HEAD_VIEW=2 run_train 1)
[ "$rc" = 1 ] && grep -q '#1 changed after gating' "$TMP/out" && ok "the train stops and names the moved head" || bad "exit $rc: $(tail -3 "$TMP/out")"
[ "$(versions_landed)" = "" ] && ok "main is unchanged" || bad "main moved: $(versions_landed)"

echo "▶ merge-train allocation: a head that moves during the gate lands nothing"
setup
rc=$(FAKE_MOVE_HEAD_DURING_GATE=2 run_train 1 2)
[ "$rc" = 1 ] && ok "the train stops" || bad "exit $rc"
[ "$(versions_landed)" = "" ] && ok "main is unchanged (not even #1's allocation)" || bad "main moved: $(versions_landed)"

echo "▶ merge-train allocation: a hook that fails builds no train"
setup
rc=$(run_train 1 5)
[ "$rc" = 1 ] && grep -q 'could not allocate versions' "$TMP/out" && grep -q 'fixture hook: refusing' "$TMP/out" && ok "the train exits 1 and shows the hook's output" || bad "exit $rc: $(tail -4 "$TMP/out")"
[ ! -e "$TMP/fake/gated-trees" ] && ok "nothing was gated" || bad "a gate ran"
[ "$(versions_landed)" = "" ] && ok "nothing landed" || bad "main moved"

echo "▶ merge-train allocation: --dry-run shows the allocation and lands nothing"
setup
rc=$(run_train --dry-run 1 2)
[ "$rc" = 0 ] && grep -q 'packs/p: 1.1.0 -> 1.2.0' "$TMP/out" && ok "it prints what the hook allocated" || bad "exit $rc: $(tail -4 "$TMP/out")"
[ "$(versions_landed)" = "" ] && ok "nothing landed" || bad "main moved"

echo "▶ merge-train allocation: a repo without the hook is unchanged"
setup 0
rc=$(run_train 1 2)
[ "$rc" = 0 ] && gh_merged 1 && gh_merged 2 && ok "both land through gh pr merge, as before" || bad "exit $rc, merge requests: $(cat "$TMP/fake/merge-requests" 2>/dev/null)"
[ "$(on_main packs/p/version)" = 1.0.0 ] && ok "and nothing moved the version" || bad "version moved without a hook"
setup
rc=$(OPENWOP_TRAIN_ALLOCATE=off run_train 1)
[ "$rc" = 0 ] && gh_merged 1 && [ "$(on_main packs/p/version)" = 1.0.0 ] && ok "OPENWOP_TRAIN_ALLOCATE=off skips the hook" || bad "allocate=off: exit $rc"

# ── the import-closure allowlist: this repo's own hook settles it (ADR 1252 D3) ─────
AL=scripts/distribution-import-closure.allowlist.json
# imp_setup <pr>… — `setup`, with this repo's real hook and real import scan over a small tree:
# feature b is imported by features/a/x0.ts, the one listed site. Only gen-distribution.mjs
# is a stand-in, for the registries it reads. The typescript package is in the main checkout
# alone, as before a train's install.
#   pr21, pr22 each add one import of b, its site and a record   pr23 adds an import it does not list
#   pr24 lists an import that is not there      pr25, pr26 list one import with different guards
#   pr27 edits main's record                    pr28 removes x0's import, site and a record
#   pr29 adds a site and no record              pr30 gives b another reason, pr31 a third
#   pr32, pr33 add an import and another field to b's group (pr33 other words)
imp_setup() {
  SETUP_PRS='' setup 0
  local n lib ts
  mkdir -p backend/typescript/src/features/a backend/typescript/src/features/b backend/typescript/node_modules
  cp "$ROOT/scripts/train-allocate-versions.sh" scripts/
  for lib in train-allocate-versions entry-module distribution-import-closure; do cp "$ROOT/scripts/lib/$lib.mjs" scripts/lib/; done
  cp "${SETTLE_UNDER_TEST:-$ROOT/scripts/lib/settle-import-allowlist.mjs}" scripts/lib/settle-import-allowlist.mjs
  for ts in "$ROOT" "$(dirname "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)")"; do
    [ ! -d "$ts/backend/typescript/node_modules/typescript" ] || { ln -sfn "$ts/backend/typescript/node_modules/typescript" backend/typescript/node_modules/typescript; break; }
  done
  cat > scripts/gen-distribution.mjs <<'GEN'
import { checkImportClosureInventory, loadImportClosureAllowlist, scanTree } from './lib/distribution-import-closure.mjs';
const root = new URL('..', import.meta.url).pathname;
export const checkImportClosureList = ({ allowlistPath }) => checkImportClosureInventory({
  edges: scanTree(root), universe: new Set(['b']), declared: () => false, allowlist: loadImportClosureAllowlist(allowlistPath, root),
});
GEN
  printf "import { aFeature } from './a/feature.js';\nimport { bFeature } from './b/feature.js';\n" > backend/typescript/src/features/index.ts
  echo '{}' > backend/typescript/package.json
  echo 'export const aFeature = 1;' > backend/typescript/src/features/a/feature.ts
  echo 'export const bFeature = 1;' > backend/typescript/src/features/b/feature.ts
  imp_import x0
  echo '{"$doc":["d"],"ceilingHistory":[{"date":"2026-01-01","count":1,"why":"first"}],"auditCore":{},"features":{"b":{"why":"a reads b","sites":["backend/typescript/src/features/a/x0.ts"]}}}' > "$AL"
  imp_edit ''
  G add -A && G commit -qm imports && G push -q origin main
  for n in "$@"; do
    G checkout -q -b "pr$n" main
    case "$n" in
      21|22) imp_import "x$n"; imp_edit "site('x$n'); rec(2, 'why $n')" ;;
      23) imp_import x23; imp_import hidden; imp_edit "site('x23'); rec(2, 'why 23')" ;;
      24) imp_edit "site('gone'); rec(2, 'why 24')" ;;
      25|26) imp_import shared; imp_edit "j.features.b.sites.push({ file: dir + 'shared.ts', guard: 'guard $n', test: '.gitignore' }); rec(2, 'why $n')" ;;
      27) imp_import x27; imp_edit "site('x27'); j.ceilingHistory[0].why = 'rewritten'; rec(2, 'why 27')" ;;
      28) G rm -q backend/typescript/src/features/a/x0.ts; imp_import x28; imp_edit "j.features.b.sites = []; site('x28'); rec(1, 'why 28')" ;;
      29) imp_import x29; imp_edit "site('x29')" ;;
      32|33) imp_import "x$n"; imp_edit "site('x$n'); j.features.b.owner = 'team $n'; rec(2, 'why $n')" ;;
      30|31) imp_import "x$n"; imp_edit "site('x$n'); j.features.b.why = 'reason $n'; rec(2, 'why $n')" ;;
    esac
    G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
    G rev-parse HEAD > "$TMP/orig-pr$n"
  done
  G checkout -q main
}
imp_import() { echo "import '../b/feature.js';" > "backend/typescript/src/features/a/$1.ts"; }
imp_edit() { node -e "
  const fs = require('fs'), j = JSON.parse(fs.readFileSync('$AL', 'utf8')), dir = 'backend/typescript/src/features/a/';
  const site = (n) => j.features.b.sites.push(dir + n + '.ts');
  const rec = (count, why) => j.ceilingHistory.push({ date: '2026-01-02', count, why });
  $1; fs.writeFileSync('$AL', JSON.stringify(j, null, 2) + '\n');"; }
# imp_list — the allowlist on stdin as `<count>:<why> …|<site> …`
imp_list() { node -e "
  const j = JSON.parse(require('fs').readFileSync(0, 'utf8'));
  console.log(j.ceilingHistory.map((r) => r.count + ':' + r.why).join(' / ') + ' | ' + j.features.b.sites.map((s) => (s.file ?? s).split('/').pop()).join(' '));"; }
# imp_refused <what> <text> <pr>… — the train stops, says <text>, gates and lands nothing
imp_refused() {
  local what="$1" text="$2" rc; shift 2
  imp_setup "$@"; rc=$(run_train "$@")
  [ "$rc" = 1 ] && grep -qF "$text" "$TMP/out" && [ ! -e "$TMP/fake/gated-trees" ] && [ "$(on_main "$AL" | imp_list)" = '1:first | x0.ts' ] \
    && ok "$what" || bad "$what: exit $rc: $(tail -6 "$TMP/out")"
}

echo "▶ import allowlist: two PRs that each add an import, its site and a record"
imp_setup 21 22
rc=$(run_train 21 22)
[ "$rc" = 0 ] && merged 21 && merged 22 && ok "both land" || bad "exit $rc: $(tail -8 "$TMP/out")"
want='1:first / 2:why 21 / 3:why 22 [Settled at merge: 2 -> 3] | x0.ts x21.ts x22.ts'
[ "$(on_main "$AL" | imp_list)" = "$want" ] && ok "main's records stay first and unchanged; one record is added, with the PR's reason and the measured count" || bad "list: $(on_main "$AL" | imp_list)"
gated_is_main && ok "main's tree is the gated tree" || bad "main is not the gated tree"

echo "▶ import allowlist: a PR that removes an import, next to one that adds one"
imp_setup 21 28
rc=$(run_train 21 28)
[ "$rc" = 0 ] && [ "$(on_main "$AL" | imp_list)" = '1:first / 2:why 21 / 2:why 28 [Settled at merge: 2 -> 2] | x21.ts x28.ts' ] \
  && ok "the removed site stays removed" || bad "exit $rc: $(on_main "$AL" | imp_list) $(tail -4 "$TMP/out")"

echo "▶ import allowlist: a field of a group that only the PR added"
imp_setup 21 32
rc=$(run_train 21 32)
[ "$rc" = 0 ] && on_main "$AL" | grep -q '"owner": "team 32"' && ok "it is kept, not dropped" || bad "exit $rc: $(tail -4 "$TMP/out")"

echo "▶ import allowlist: what the train may not settle goes back to the author, nothing gated or landed"
imp_refused "an import neither side lists" "a/hidden.ts imports 'b', which neither side lists" 21 23
imp_refused "a listed import that is not in the merged tree" "a/gone.ts x 'b' is listed, and the merged tree has no such import" 21 24
imp_refused "one site with two different guards" "a/shared.ts x 'b': the two sides say different things" 25 26
imp_refused "one feature with two different reasons" "the reason of features['b']: the two sides say different things" 30 31
imp_refused "one field of a group in two wordings" "\"owner\" of features['b']: the two sides say different things" 32 33
imp_refused "an old record that was rewritten" "the PR changed a ceilingHistory record that was already there" 21 27
imp_refused "a longer list with no reason" "the list goes from 2 to 3 sites and the PR gives no reason" 21 29

echo "▶ import allowlist: the hand command, after an owner merged main"
imp_setup 21 22 23 28
rc=$(run_train 21)
hand() { ( cd "$TMP/repo" && bash scripts/train-allocate-versions.sh settle-imports > "$TMP/out" 2>&1; echo $? ); }
cd "$TMP/repo"; git fetch -q origin
[ "$(hand)" = 1 ] && grep -q 'is not in conflict here' "$TMP/out" && ok "without a conflict it refuses" || bad "no conflict: $(cat "$TMP/out")"
git checkout -q pr22; G merge -q --no-edit origin/main > /dev/null 2>&1 || true
[ "$(hand)" = 0 ] && [ "$(imp_list < "$AL")" = "$want" ] && [ -z "$(git diff --name-only --diff-filter=U)" ] && ok "it writes what the train would, main's records first" || bad "by hand: $(cat "$TMP/out")"
# The common case for a PR that waits: settled once, then another PR lands and it is settled again.
G commit -q --no-edit; cd "$ROOT"; rc=$(run_train 28); cd "$TMP/repo"; git fetch -q origin; git checkout -q pr22
G merge -q --no-edit origin/main > /dev/null 2>&1 || true
[ "$rc" = 0 ] && [ "$(hand)" = 0 ] && [ "$(imp_list < "$AL")" = '1:first / 2:why 21 / 2:why 28 [Settled at merge: 2 -> 2] / 3:why 22 [Settled at merge: 2 -> 3] | x21.ts x28.ts x22.ts' ] \
  && ok "settled a second time, after another landing, it carries one settled note" || bad "second time (train $rc): $(imp_list < "$AL" 2>/dev/null) $(cat "$TMP/out")"
git merge --abort; git checkout -q pr23; G merge -q --no-edit origin/main > /dev/null 2>&1 || true; cp "$AL" "$TMP/before"
[ "$(hand)" = 1 ] && cmp -s "$AL" "$TMP/before" && [ "$(git diff --name-only --diff-filter=U)" = "$AL" ] && ok "a refusal leaves the conflict as it was" || bad "refusal by hand: $(cat "$TMP/out")"
git merge --abort; cd "$ROOT"

# ── check-pack-version-bump: a PR may leave the version to the train ────────
# vb_setup <scope|none|broken> — a repo whose PR branch changes packs/vendor.x's
# content and keeps its version; HEAD is that branch, origin/main the base.
vb_setup() {
  rm -rf "$TMP/vb.git" "$TMP/vb"
  G init -q --bare -b main "$TMP/vb.git"
  G clone -q "$TMP/vb.git" "$TMP/vb" 2>/dev/null
  cd "$TMP/vb"
  mkdir -p scripts packs/vendor.x packs/core.y
  cp "${VB_UNDER_TEST:-$ROOT/scripts/check-pack-version-bump.mjs}" scripts/check-pack-version-bump.mjs
  case "$1" in
    none) ;;
    broken) printf '#!/usr/bin/env bash\nexit 1\n' > scripts/train-allocate-versions.sh ;;
    *) printf '#!/usr/bin/env bash\n[ "$1" = scope ] && echo %s\n' "$1" > scripts/train-allocate-versions.sh ;;
  esac
  echo '{"name":"vendor.x","version":"1.0.0","nodes":[{"typeId":"a"}]}' > packs/vendor.x/pack.json
  echo '{"name":"core.y","version":"1.0.0","nodes":[{"typeId":"a"}]}' > packs/core.y/pack.json
  G add -A && G commit -qm base && G push -q origin main
  G checkout -q -b pr
}
vb_change() { echo "{\"name\":\"$1\",\"version\":\"$2\",\"nodes\":[{\"typeId\":\"a\"},{\"typeId\":\"b\"}]}" > "packs/$1/pack.json"; G commit -qam change; }
vb_run() { ( cd "$TMP/vb" && node scripts/check-pack-version-bump.mjs > "$TMP/vb.out" 2>&1; echo $? ); }

echo "▶ check-pack-version-bump: a pack the train allocates may keep main's version on a PR branch"
vb_setup none; vb_change vendor.x 1.0.0
[ "$(vb_run)" = 1 ] && ok "without the hook, a content change at the same version fails (as before)" || bad "no hook: $(cat "$TMP/vb.out")"
vb_setup packs/vendor.; vb_change vendor.x 1.0.0
[ "$(vb_run)" = 0 ] && grep -q 'pending: packs/vendor.x/pack.json' "$TMP/vb.out" && ok "with the hook, it is PENDING for the train, and says so" || bad "hook: $(cat "$TMP/vb.out")"
rc=$( cd "$TMP/vb" && OPENWOP_TRAIN_GATE=1 node scripts/check-pack-version-bump.mjs > "$TMP/vb.out" 2>&1; echo $? )
[ "$rc" = 1 ] && ok "...but the gated train tree (OPENWOP_TRAIN_GATE=1) is strict" || bad "train gate was relaxed"
vb_setup packs/vendor.; vb_change core.y 1.0.0
[ "$(vb_run)" = 1 ] && ok "a pack outside the hook's scope is strict" || bad "out of scope relaxed: $(cat "$TMP/vb.out")"
vb_setup packs/vendor.; vb_change vendor.x 0.9.0
[ "$(vb_run)" = 1 ] && grep -q BACKWARDS "$TMP/vb.out" && ok "a version that went backwards still fails" || bad "backwards: $(cat "$TMP/vb.out")"
vb_setup broken; vb_change vendor.x 1.0.0
[ "$(vb_run)" = 1 ] && ok "a hook whose scope fails leaves the check strict" || bad "broken scope relaxed: $(cat "$TMP/vb.out")"
cd "$ROOT"

echo
echo "== merge-train allocate: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
