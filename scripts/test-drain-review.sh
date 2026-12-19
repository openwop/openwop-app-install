#!/usr/bin/env bash
# Behaviour test: drain-backlog.sh trains a RISKY PR only with local/review = success
# on its exact head, and starts nothing while a pause file exists (ADR 1230
# correction, 2026-12-06).
#
# MEASURED 2026-12-06: the drain put #6618 (a deploy-rollback/gate script PR with no
# review pass) into a train while the release manager was holding it for review. The
# drain selected any non-draft, non-conflicting PR. This drives the REAL
# drain-backlog.sh against a throwaway repo whose origin/main carries the REAL
# scripts/lib/risk-rules.mjs, with a recording merge-train, a fake `gh` (PR list,
# per-PR file lists, per-sha commit statuses, live heads) and a fake bus. It proves:
#   risky, no review          → skipped, logged "skipped — risky (<areas>), no local/review success on <sha>";
#   risky, success on head    → selected;
#   risky, success on OLD sha → skipped;
#   classification error      → skipped (fail closed);
#   low risk                  → selected, as before;
#   rules                     → read from the repo's origin/main, not the drain's tree;
#   head moved in the slot    → that train is not run, the PR is dropped;
#   expected heads            → passed to merge-train.sh (OPENWOP_TRAIN_EXPECT_HEADS);
#   review flipped in the slot→ that train is not run, the PR is dropped;
#   pause written in the slot → that train does not start (global and per repo);
#   drain.pause / .pause.demo → no train, logged with the file's first line;
#   origin/main unreadable    → fail closed, not "no review lane".
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/drain-review.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }

# ── a throwaway repo: recording merge-train + the real risk rules on origin/main ──
mkdir -p "$TMP/origin.git"; G init -q --bare -b main "$TMP/origin.git"
G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
(
  cd "$TMP/repo" || exit 1
  mkdir -p scripts/lib
  printf '#!/usr/bin/env bash\necho "TRAIN $*" >> "%s/train-called"\necho "EXPECT ${OPENWOP_TRAIN_EXPECT_HEADS:-}" >> "%s/train-expect"\nexit 0\n' "$TMP" "$TMP" > scripts/merge-train.sh
  chmod +x scripts/merge-train.sh
  cp "$ROOT/scripts/lib/risk-rules.mjs" scripts/lib/risk-rules.mjs
  G add -A && G commit -qm base && G push -q origin main
  git remote set-head origin main >/dev/null 2>&1
)

mkdir -p "$TMP/bin" "$TMP/bus" "$TMP/gh" "$TMP/home/.config/openwop"
# main-health runs `npm run ci:quick` on bare main: green.
printf '#!/usr/bin/env bash\necho "quick checks green"\nexit 0\n' > "$TMP/bin/npm"
# The fake gh. Data lives in $TMP/gh:
#   prs.json        the open-PR listing (filtered by the drain's own --jq)
#   files-<n>       `pr diff <n> --name-only` (missing = gh fails)
#   status-<sha>    the combined status of <sha> (missing = no statuses)
#   head-<n>        the live head `pr view` returns (missing = the listing's)
cat > "$TMP/bin/gh" <<EOF
#!/usr/bin/env bash
D="$TMP/gh"
jqexpr=""; prev=""
for a in "\$@"; do { [ "\$prev" = "--jq" ] || [ "\$prev" = "-q" ]; } && jqexpr="\$a"; prev="\$a"; done
out() { if [ -n "\$jqexpr" ]; then jq -r "\$jqexpr"; else cat; fi; }
case "\$1 \$2" in
  "pr list") out < "\$D/prs.json" ;;
  "pr diff") [ -r "\$D/files-\$3" ] || { echo "could not find pull request diff" >&2; exit 1; }; cat "\$D/files-\$3" ;;
  "pr view")
    if [ -r "\$D/head-\$3" ]; then h=\$(cat "\$D/head-\$3"); else h=\$(jq -r ".[]|select(.number==\$3)|.headRefOid" "\$D/prs.json"); fi
    printf '{"headRefOid":"%s"}' "\$h" | out ;;
  "api repos/"*)
    sha=\$(printf '%s' "\$2" | sed -E 's#.*/commits/([^/]+)/status#\1#')
    if [ -r "\$D/status-\$sha" ]; then out < "\$D/status-\$sha"; else echo '{"statuses":[]}' | out; fi ;;
  *) exit 0 ;;
esac
EOF
cat > "$TMP/bin/gcloud" <<EOF
#!/usr/bin/env bash
if [ "\$1" = storage ] && [ "\$2" = cp ]; then cp "\$3" "$TMP/bus/\$(basename "\$4")"; exit 0; fi
exit 1
EOF
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"
# The heavy slot: a passthrough. $TMP/heavy-hook, when present, runs first and is
# removed: it is what changes "while the train waits for the slot".
printf '#!/usr/bin/env bash\nshift\n[ "$1" = -- ] && shift\nif [ -x "%s/heavy-hook" ]; then "%s/heavy-hook"; rm -f "%s/heavy-hook"; fi\nexec "$@"\n' "$TMP" "$TMP" "$TMP" > "$TMP/heavy"; chmod +x "$TMP/heavy"
# git, with reads of origin/main's tree failing while $TMP/git-fail exists.
REAL_GIT="$(command -v git)"
cat > "$TMP/bin/git" <<EOF
#!/usr/bin/env bash
if [ -e "$TMP/git-fail" ]; then
  for a in "\$@"; do case "\$a" in 'origin/main^{tree}'|origin/main:*) echo "fatal: simulated read failure" >&2; exit 128 ;; esac; done
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$TMP/bin/git"
printf '#!/usr/bin/env bash\necho fit\n' > "$TMP/preflight"

export HOME="$TMP/home"
export OPENWOP_HEAVY="$TMP/heavy"
export OPENWOP_NIGHT_CONFIG="$TMP/repos"
export OPENWOP_DRAIN_LOGS="$TMP/reports"
export OPENWOP_RELEASE_ENV="$TMP/no-such-env"
export OPENWOP_MAIN_HEALTH_WT="$TMP/health-wt"
export OPENWOP_DRAIN_PER_REPO=1
export OPENWOP_RELEASE_BUS_BUCKET=test-bucket
export OPENWOP_PREFLIGHT_MACHINE_CMD="bash $TMP/preflight"
unset OPENWOP_CFG_DIR OPENWOP_LOG_DIR OPENWOP_RELEASE_BUS OPENWOP_DRAIN_SKIP OPENWOP_DRAIN_NEVER \
      OPENWOP_DRAIN_MAIN_HEALTH_TTL_H OPENWOP_DRAIN_SKIP_GATED OPENWOP_DRAIN_PAUSE_DIR OPENWOP_BATCH_WIDE_FILES
# A commented-out repo stays out (the night-repos convention).
printf '# paused by a test: other=%s\ndemo=%s\n' "$TMP/nowhere" "$TMP/repo" > "$TMP/repos"

# The PRs (sorted by changedFiles, as the drain sorts them):
#   #3 low risk                       #4 gate script, no review
#   #5 gate script, reviewed at head  #6 migration, reviewed at an OLD head
#   #7 its file list cannot be read   #8 custom/ — low risk under the real rules
pr() { printf '{"number":%s,"mergeable":"MERGEABLE","changedFiles":%s,"baseRefName":"main","isDraft":false,"headRefOid":"%s"}' "$1" "$1" "$2"; }
printf '[%s,%s,%s,%s,%s,%s]' "$(pr 3 head3)" "$(pr 4 head4)" "$(pr 5 head5)" "$(pr 6 head6new)" "$(pr 7 head7)" "$(pr 8 head8)" > "$TMP/gh/prs.json"
echo frontend/react/src/App.tsx              > "$TMP/gh/files-3"
echo scripts/deploy-rollback.sh              > "$TMP/gh/files-4"
echo scripts/deploy-rollback.sh              > "$TMP/gh/files-5"
echo backend/typescript/src/storage/migrations/0099_x.sql > "$TMP/gh/files-6"
echo custom/tool.txt                          > "$TMP/gh/files-8"
status() { printf '{"statuses":[{"context":"%s","state":"%s","description":"x"}]}' "$2" "$3" > "$TMP/gh/status-$1"; }
status head5 local/review success
status head6old local/review success     # the review was for a head #6 no longer has
status head4 local/witness success        # a witness alone is not a review

drain() { bash "$ROOT/scripts/drain-backlog.sh" --repo demo > "$TMP/out" 2>&1; }
count() { if [ -r "$1" ]; then wc -l < "$1" | tr -d ' '; else echo 0; fi; }
last_train() { tail -1 "$TMP/train-called" 2>/dev/null; }
has() { case " $(last_train | sed 's/^TRAIN //') " in *" $1 "*) return 0 ;; esac; return 1; }

echo "drain: risky PRs need local/review on their exact head"

# 1. Selection.
drain
[ "$(count "$TMP/train-called")" = 1 ] && ok "a train ran ($(last_train))" || bad "a train ran; out: $(tail -8 "$TMP/out")"
has 3 && ok "low-risk #3 is selected, as before" || bad "low-risk #3 selected ($(last_train))"
! has 4 && ok "risky #4 with no local/review is skipped" || bad "risky #4 with no review was trained ($(last_train))"
grep -qF 'drain: #4 skipped — risky (gate), no local/review success on head4' "$TMP/out" \
  && ok "…and logged: drain: #4 skipped — risky (gate), no local/review success on head4" || bad "#4's skip line: $(grep '#4' "$TMP/out")"
has 5 && ok "risky #5 with local/review success on its exact head is selected" || bad "#5 selected ($(last_train))"
! has 6 && ok "risky #6 with success only on an OLD head is skipped" || bad "#6 (old-head review) was trained ($(last_train))"
grep -qF 'drain: #6 skipped — risky (migration,erasure-tenant), no local/review success on head6new' "$TMP/out" \
  && ok "…and its log names the head it checked" || bad "#6's skip line: $(grep '#6' "$TMP/out")"
! has 7 && ok "#7, whose files cannot be read, is skipped (fail closed)" || bad "#7 (unclassifiable) was trained"
grep -qF 'drain: #7 skipped — cannot classify it' "$TMP/out" && ok "…and the log says why" || bad "#7's skip line: $(grep '#7' "$TMP/out")"
has 8 && ok "#8 (custom/) is low risk under the current rules and selected" || bad "#8 selected ($(last_train))"
grep -q 'other' "$TMP/out" && bad "the commented-out repo was drained" || ok "a commented-out night-repos line is still skipped"

# 2. The rules come from the repo's origin/main, not this checkout. Another clone
# pushes rules that call custom/ a gate area; the drain's dir is NOT updated.
G clone -q "$TMP/origin.git" "$TMP/other" 2>/dev/null
(
  cd "$TMP/other" || exit 1
  awk '{print} /^export const RULES = \[$/ {print "  { id: '\''gate'\'', label: '\''test rule'\'', lanes: ['\''review'\''], pattern: /^custom\\//, docs: [] },"}' \
    scripts/lib/risk-rules.mjs > r.tmp && mv r.tmp scripts/lib/risk-rules.mjs
  G commit -qam "rules: custom/ is a gate path" && G push -q origin main
)
drain
! has 8 && ok "origin/main's new rule applies: #8 is now risky and skipped" || bad "#8 still trained under origin/main's rules ($(last_train))"
grep -qF 'drain: #8 skipped — risky (gate), no local/review success on head8' "$TMP/out" && ok "…and logged as risky (gate)" || bad "#8 line: $(grep '#8' "$TMP/out")"

# 3. Broken rules at origin/main → every PR skipped, nothing trained.
( cd "$TMP/other" && echo 'export const RULES = [ syntax error' > scripts/lib/risk-rules.mjs && G commit -qam broken && G push -q origin main )
before="$(count "$TMP/train-called")"
drain
[ "$(count "$TMP/train-called")" = "$before" ] && ok "unloadable rules at origin/main → no train (fail closed)" || bad "broken rules → a train ran ($(last_train))"
grep -qF 'cannot classify PRs' "$TMP/out" && ok "…and the log says the rules cannot be read" || bad "broken-rules line: $(tail -5 "$TMP/out")"
( cd "$TMP/other" && git checkout -q HEAD~1 -- scripts/lib/risk-rules.mjs && G commit -qam fixed && G push -q origin main )

# 4. A reviewed head that moves while the train waits for the slot is not trained.
echo head5-pushed-later > "$TMP/gh/head-5"
before="$(count "$TMP/train-called")"
drain
[ "$(count "$TMP/train-called")" = "$before" ] && ok "#5's head moved after its review check → that train did not run" || bad "moved head → train ran ($(last_train))"
grep -qF "#5's head moved after its review check" "$TMP/out" && ok "…and the drain dropped #5 and said so" || bad "moved-head line: $(tail -5 "$TMP/out")"
rm -f "$TMP/gh/head-5"

# 4b. EVERY selected head reaches merge-train.sh as OPENWOP_TRAIN_EXPECT_HEADS, the
# low-risk #3 included: it was rated low risk at head3 only, so a risky commit pushed
# while the train waits must not be trained (#6659 follow-up).
drain
[ "$(tail -1 "$TMP/train-expect")" = "EXPECT 3:head3 5:head5" ] && ok "merge-train.sh gets OPENWOP_TRAIN_EXPECT_HEADS=3:head3 5:head5 (low-risk heads too)" || bad "expected heads: $(tail -1 "$TMP/train-expect" 2>/dev/null)"

# 4c. A review flipped to failure while the train waits for the slot stops it.
cat > "$TMP/heavy-hook" <<EOF
#!/usr/bin/env bash
printf '%s' '{"statuses":[{"context":"local/review","state":"failure","description":"x"}]}' > "$TMP/gh/status-head5"
EOF
chmod +x "$TMP/heavy-hook"
before="$(count "$TMP/train-called")"
drain
[ "$(count "$TMP/train-called")" = "$before" ] && ok "local/review flipped to failure in the slot wait → no train" || bad "flipped review → a train ran ($(last_train))"
grep -qF "drain-review: #5 local/review on head5 is failure, no longer success" "$TMP/out" && grep -qF "#5's review changed while the train waited" "$TMP/out" \
  && ok "…logged, and #5 dropped from the train" || bad "flipped-review lines: $(tail -4 "$TMP/out")"
drain
! has 5 && grep -qF 'drain: #5 skipped — risky (gate), no local/review success on head5' "$TMP/out" && ok "next pass: #5 is skipped at selection" || bad "#5 next pass: $(last_train)"
status head5 local/review success

# 4d. A pause written while the train waits for the slot stops it before it starts.
for pf in drain.pause drain.pause.demo; do
  printf '#!/usr/bin/env bash\necho "51: stop, late" > "%s/home/.config/openwop/%s"\n' "$TMP" "$pf" > "$TMP/heavy-hook"; chmod +x "$TMP/heavy-hook"
  before="$(count "$TMP/train-called")"
  drain
  [ "$(count "$TMP/train-called")" = "$before" ] && ok "$pf written in the slot wait → the train does not start" || bad "late $pf → a train ran ($(last_train))"
  grep -qF "drain: paused by $TMP/home/.config/openwop/$pf (51: stop, late) — written while the train waited" "$TMP/out" \
    && ok "…logged with the file and its first line" || bad "late $pf line: $(tail -3 "$TMP/out")"
  rm -f "$TMP/home/.config/openwop/$pf"
done

# 5. The pause switch: global, then per repo. Nothing starts while either exists.
echo "51: holding for #6618 review" > "$TMP/home/.config/openwop/drain.pause"
before="$(count "$TMP/train-called")"
drain
[ "$(count "$TMP/train-called")" = "$before" ] && ok "drain.pause → no train" || bad "drain.pause → a train ran"
grep -qF "drain: paused by $TMP/home/.config/openwop/drain.pause (51: holding for #6618 review)" "$TMP/out" \
  && ok "…logged with the file and its first line" || bad "pause line: $(tail -3 "$TMP/out")"
rm -f "$TMP/home/.config/openwop/drain.pause"
printf 'only demo\nsecond line\n' > "$TMP/home/.config/openwop/drain.pause.demo"
drain
[ "$(count "$TMP/train-called")" = "$before" ] && ok "drain.pause.demo → no demo train" || bad "drain.pause.demo → a train ran"
grep -qF "drain.pause.demo (only demo)" "$TMP/out" && ok "…logged with its first line only" || bad "per-repo pause line: $(tail -3 "$TMP/out")"
rm -f "$TMP/home/.config/openwop/drain.pause.demo"
drain
[ "$(count "$TMP/train-called")" = $((before+1)) ] && ok "pause removed → the drain trains again ($(last_train))" || bad "unpaused → train ran; out: $(tail -5 "$TMP/out")"

# 6. origin/main unreadable: not "a repo with no review lane" — fail closed.
touch "$TMP/git-fail"
before="$(count "$TMP/train-called")"
drain
rm -f "$TMP/git-fail"
[ "$(count "$TMP/train-called")" = "$before" ] && ok "git cannot read origin/main → no train (not mistaken for a repo with no review lane)" || bad "unreadable origin/main → a train ran ($(last_train))"
grep -qF 'cannot read origin/main' "$TMP/out" && ok "…and the log says so" || bad "unreadable-main line: $(grep -i 'classify\|review lane' "$TMP/out" | head -2)"

echo
if [ "$fail" -eq 0 ]; then echo "drain review: ${pass}/${pass} passed"; else echo "drain review: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
