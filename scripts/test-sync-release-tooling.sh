#!/usr/bin/env bash
# Behaviour test for scripts/sync-release-tooling.sh, on throwaway git repos.
#
# An upstream repo (U) and a white-label (W, with a bare origin O) that took U's
# tooling in a full sync and then edited two files locally. U then moves on, and
# the sync must:
#   1. CLEAN MERGE  keep W's local edit AND take U's change (lib/helper.sh), and add
#                   the helper U started using (lib/added.sh);
#   2. CONFLICT     leave a conflicting file as it is (lib/lock.sh), with no conflict
#                   marker anywhere, AND hold every file that uses it, transitively
#                   (train.sh, test-train.sh), though each would merge cleanly alone;
#   3. REFS         skip a file whose new version needs a file W lacks (deploy.sh
#                   starts running the excluded product-check.mjs);
#   4. IDEMPOTENT   a re-run pushes nothing and opens no second PR; after the PR
#                   merges, a re-run changes nothing at all;
#   5. OWNERSHIP    a branch someone else committed to is never force-pushed.
# Each is red on a version without its guard (checked by sabotaging each guard).
set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SYNC="$ROOT/scripts/sync-release-tooling.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/test-sync-tooling.XXXXXX")"
trap 'rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name "Sync Test"
git config --global user.email "sync-test@example.invalid"
git config --global init.defaultBranch main
git config --global commit.gpgsign false
export OPENWOP_RELEASE_BUS=off

PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi }   # check <name> <shell condition>

# ── upstream U, version 1 ───────────────────────────────────────────────────
U="$T/U"; mkdir -p "$U/scripts/lib"
git -C "$U" init -q
cat > "$U/scripts/release-tooling.list" <<'EOF'
deploy.sh
train.sh
test-train.sh
!product-check.mjs   # a product check: excluded, and hard where deploy.sh runs it
EOF
printf '#!/usr/bin/env bash\nROOT=x\n. "$ROOT/scripts/lib/helper.sh"\necho "deploy v1"\n' > "$U/scripts/deploy.sh"
printf '#!/usr/bin/env bash\n# helper top\nh1\nh2\nh3\nh4\nh5\necho "helper v1"\n' > "$U/scripts/lib/helper.sh"
printf '#!/usr/bin/env bash\nROOT=x\n. "$ROOT/scripts/lib/lock.sh"\nt1\nt2\nt3\necho "train v1"\n' > "$U/scripts/train.sh"
printf '#!/usr/bin/env bash\nlock line 1\nlock line 2\nlock line 3\n' > "$U/scripts/lib/lock.sh"
printf '#!/usr/bin/env bash\nROOT=x\nbash "$ROOT/scripts/train.sh"\necho "test v1"\n' > "$U/scripts/test-train.sh"
printf 'console.log(1)\n' > "$U/scripts/product-check.mjs"
chmod +x "$U"/scripts/*.sh "$U"/scripts/lib/*.sh
git -C "$U" add -A; git -C "$U" commit -q -m "upstream v1"
U1="$(git -C "$U" rev-parse HEAD)"

# ── white-label W: a full sync of U1 (without the product check), then local edits ─
O="$T/O.git"; git init -q --bare "$O"
S="$T/seed"; git init -q "$S"; mkdir -p "$S/scripts"
(cd "$U" && git archive "$U1" scripts) | tar -x -C "$S"
rm "$S/scripts/product-check.mjs" "$S/scripts/release-tooling.list"
git -C "$S" add -A; git -C "$S" commit -q -m "sync: white-label bundle from openwop-app @ ${U1:0:10}"
sed -i.bak 's/^# helper top$/# helper top, with a LOCAL EDIT/' "$S/scripts/lib/helper.sh"
sed -i.bak 's/^lock line 2$/lock line 2 LOCAL/' "$S/scripts/lib/lock.sh"
rm -f "$S"/scripts/lib/*.bak
git -C "$S" add -A; git -C "$S" commit -q -m "local edits"
git -C "$S" push -q "$O" main
W="$T/W"; git clone -q "$O" "$W"
W_MAIN="$(git -C "$W" rev-parse origin/main)"

# ── upstream U, version 2 ───────────────────────────────────────────────────
sed -i.bak 's/^echo "helper v1"$/echo "helper v2"/' "$U/scripts/lib/helper.sh"
printf '. "$ROOT/scripts/lib/added.sh"\n' >> "$U/scripts/lib/helper.sh"
printf '#!/usr/bin/env bash\necho added\n' > "$U/scripts/lib/added.sh"; chmod +x "$U/scripts/lib/added.sh"
sed -i.bak 's/^lock line 2$/lock line 2 UPSTREAM/' "$U/scripts/lib/lock.sh"
sed -i.bak 's/^echo "train v1"$/echo "train v2"/' "$U/scripts/train.sh"
sed -i.bak 's/^echo "test v1"$/echo "test v2"/' "$U/scripts/test-train.sh"
sed -i.bak 's/^echo "deploy v1"$/node "$ROOT\/scripts\/product-check.mjs"; echo "deploy v2"/' "$U/scripts/deploy.sh"
rm -f "$U"/scripts/*.bak "$U"/scripts/lib/*.bak
git -C "$U" add -A; git -C "$U" commit -q -m "upstream v2"
U2="$(git -C "$U" rev-parse HEAD)"

# A gh stub: one open PR once created.
cat > "$T/gh" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$T/gh.log"
case "\$1 \$2" in
  "pr list") [ -f "$T/pr" ] && cat "$T/pr"; exit 0 ;;
  "pr create") echo 7 > "$T/pr"; echo "https://example.invalid/pull/7" ;;
esac
exit 0
EOF
chmod +x "$T/gh"; : > "$T/gh.log"
printf 'wl=%s\nupstream-itself=%s\n' "$W" "$U" > "$T/night-repos"
run() { OPENWOP_NIGHT_CONFIG="$T/night-repos" OPENWOP_TOOLING_UPSTREAM="$U" OPENWOP_TOOLING_SCRATCH="$T/scratch" \
  OPENWOP_GH="$T/gh" "$SYNC" --upstream-ref main "$@" > "$T/out" 2>&1; }
BR=refs/heads/chore/release-tooling-sync
on_branch() { git -C "$O" show "$BR:scripts/$1" 2>/dev/null; }
on_main() { git -C "$O" show "main:scripts/$1" 2>/dev/null; }

echo "== dry run"
run --dry-run
check "dry run reports the added file"          "grep -q 'scripts/lib/added.sh' '$T/out'"
check "dry run reports the conflict"            "grep -A1 'CONFLICTING' '$T/out' | grep -q 'scripts/lib/lock.sh'"
check "dry run pushes nothing"                  "! git -C '$O' rev-parse -q --verify $BR >/dev/null"
check "the upstream repo itself is skipped"     "! grep -q '== upstream-itself' '$T/out'"

echo "== first run"
run; cp "$T/out" "$T/out1"
check "the branch was pushed"                   "git -C '$O' rev-parse -q --verify $BR >/dev/null"
check "commit subject names upstream"           "git -C '$O' log -1 --format=%s $BR | grep -qF 'chore(tooling): sync release tooling from openwop-app @ ${U2:0:10}'"
check "commit carries the trailer"              "git -C '$O' log -1 --format=%B $BR | grep -qx 'Release-Tooling-From: $U2'"
check "commit is signed off"                    "git -C '$O' log -1 --format=%B $BR | grep -q '^Signed-off-by: '"
check "1 clean merge keeps the local edit"      "on_branch lib/helper.sh | grep -q 'LOCAL EDIT'"
check "1 clean merge takes upstream's change"   "on_branch lib/helper.sh | grep -q 'helper v2'"
check "1 a missing file is added, executable"   "git -C '$O' ls-tree $BR scripts/lib/added.sh | grep -q '^100755'"
check "2 the conflicting file is left as is"    "[ \"\$(on_branch lib/lock.sh)\" = \"\$(on_main lib/lock.sh)\" ]"
check "2 no conflict marker is ever written"    "! git -C '$O' grep -qE '^(<<<<<<<|>>>>>>>)' $BR -- scripts"
check "2 its user is held"                      "on_branch train.sh | grep -q 'train v1'"
check "2 its user's user is held"               "on_branch test-train.sh | grep -q 'test v1'"
check "2 the hold is reported"                  "grep -q 'scripts/train.sh — uses scripts/lib/lock.sh' '$T/out'"
check "3 a file needing an absent file is skipped" "on_branch deploy.sh | grep -q 'deploy v1'"
check "3 the skip names the missing file"       "grep -q 'scripts/deploy.sh — needs scripts/product-check.mjs' '$T/out'"
check "the manifest records the merge base"     "on_branch release-tooling.paths | grep -q \"^scripts/lib/helper.sh	$U2\$\""
check "one PR was opened"                       "[ \"\$(grep -c '^pr create' '$T/gh.log')\" = 1 ]"
check "main itself is untouched"                "[ \"\$(git -C '$O' rev-parse main)\" = '$W_MAIN' ]"

echo "== second run, nothing new upstream"
B1="$(git -C "$O" rev-parse $BR)"
run
check "4 a re-run pushes nothing"               "[ \"\$(git -C '$O' rev-parse $BR)\" = '$B1' ]"
check "4 a re-run opens no second PR"           "[ \"\$(grep -c '^pr create' '$T/gh.log')\" = 1 ]"

echo "== after the PR merges"
git -C "$W" fetch -q origin
git -C "$W" merge -q --no-ff --no-edit origin/chore/release-tooling-sync
git -C "$W" push -q origin main
M1="$(git -C "$O" rev-parse main)"; calls="$(wc -l < "$T/gh.log")"
run
check "4 nothing to change is reported"         "grep -q 'nothing to change' '$T/out'"
check "4 main and the branch do not move"       "[ \"\$(git -C '$O' rev-parse main)\" = '$M1' ] && [ \"\$(git -C '$O' rev-parse $BR)\" = '$B1' ]"
check "4 gh is not called"                      "[ \"\$(wc -l < '$T/gh.log')\" = '$calls' ]"
check "4 the base is now the tooling sync"      "grep -q 'base: tooling sync' '$T/out'"

echo "== someone else committed to the branch"
printf 'echo "helper v3"\n' >> "$U/scripts/lib/helper.sh"
git -C "$U" commit -q -am "upstream v3"
git -C "$W" checkout -q -b mine origin/chore/release-tooling-sync
echo "a hand fix" > "$W/scripts/hand-fix.txt"; git -C "$W" add scripts/hand-fix.txt; git -C "$W" commit -q -m "fix: by hand"
git -C "$W" push -q origin HEAD:chore/release-tooling-sync
B2="$(git -C "$O" rev-parse $BR)"
run
check "a branch with a foreign commit is not force-pushed" "[ \"\$(git -C '$O' rev-parse $BR)\" = '$B2' ]"
check "and the skip says why"                   "grep -q 'holds a commit this tool did not write' '$T/out'"

# ── 6. THE REAL LIST: a data file naming repo paths never syncs the product ──
# The reader follows every file-shaped token, so scripts/docs-lane-opaque.tsv (the
# docs lane's table of THIS repo's tests, whose `runs` column names the product
# scripts they spawn) once pulled ~27 product checks into the closure: 96 files
# instead of 69 (measured 2026-12-12). Checked on this repo's own list at HEAD (the
# commit a gate or train is testing), so it reds when the list stops excluding it.
echo "== the real list at HEAD"
REAL_LIST="$ROOT/scripts/release-tooling.list"
OPAQUE="$ROOT/scripts/docs-lane-opaque.tsv"
if [ -f "$REAL_LIST" ] && [ -f "$OPAQUE" ] && git -C "$ROOT" rev-parse -q --verify HEAD >/dev/null; then
  node "$ROOT/scripts/lib/release-tooling.mjs" closure --repo "$ROOT" --rev HEAD --list "$REAL_LIST" > "$T/real-closure" 2> "$T/real-closure.err"
  check "6 the real list's closure computes"      "[ -s '$T/real-closure' ] && [ ! -s '$T/real-closure.err' ]"
  check "6 the opaque table is not synced"         "! grep -qx 'file scripts/docs-lane-opaque.tsv' '$T/real-closure'"
  check "6 nothing is followed out of the table"   "! grep -q '^edge scripts/docs-lane-opaque.tsv ' '$T/real-closure'"
  # Every scripts/ path the table's `runs` column names (dir/ entries aside) is a
  # script some test spawns. One may be in the closure only because release tooling
  # itself uses it (deploy.sh runs publish-evidence.sh): it needs an incoming edge
  # from a file other than the table.
  awk -F'\t' '!/^#/ && $1 != "test" {n=split($4, a, ","); for (i=1;i<=n;i++) if (a[i] ~ /^scripts\/.*[^\/]$/) print a[i]}' "$OPAQUE" | sort -u > "$T/opaque-runs"
  awk '$1=="edge" && $2!="scripts/docs-lane-opaque.tsv" {print $4}' "$T/real-closure" | sort -u > "$T/real-used"
  leaked="$(grep '^file ' "$T/real-closure" | sed 's/^file //' | grep -xF -f "$T/opaque-runs" | grep -vxF -f "$T/real-used" | tr '\n' ' ')"
  check "6 the table names scripts (the check is not vacuous)" "[ -s '$T/opaque-runs' ]"
  check "6 no script the table names is synced${leaked:+ (leaked: $leaked)}" "[ -z '$leaked' ]"
else
  bad "6 the real list, scripts/docs-lane-opaque.tsv or HEAD is missing"
fi

echo
echo "test-sync-release-tooling: $PASS passed, $FAIL failed"
if [ "$FAIL" -ne 0 ]; then echo "--- last output:"; cat "$T/out"; [ -f "$T/out1" ] && { echo "--- first run:"; cat "$T/out1"; }; exit 1; fi
