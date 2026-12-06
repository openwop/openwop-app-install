#!/usr/bin/env bash
# ADR 1169 F2a / F3 / F7 — behaviour test for `scripts/batch.sh auto` (the
# integrator), its fix requests, and scripts/factory-switch.sh (the off switch).
#
# Offline: a throwaway origin, a fake `gh` that keeps PRs, labels and commit
# statuses in files (and merges for real into the throwaway origin), a fake `npm`
# whose full gate is red iff BREAK is in the tree and red ONCE with a worker
# timeout iff MACHINE is, and a bus stub that records notes. Nothing reaches
# GitHub or the release bus.
#
# PRs: #1 #2 share a backend feature (one sub-batch); #3 reds the gate (BREAK) and
# names its owner session; #4 has local/pr-bar only on an OLD head; #5 is labelled
# hold; #6 changes a lockfile (risky: needs local/review); #7 is a draft; #8 reds
# once on a worker timeout (MACHINE); #9 conflicts with main; #10 has no status;
# #11 touches billing (a security area only the review lane of risk-rules.mjs flags).
set -euo pipefail
export OPENWOP_RELEASE_BUS=off
# ADR 1229: merge-train.sh's own switches never leak in from the gate running this.
unset OPENWOP_TRAIN_ADR1229 OPENWOP_TRAIN_FLAKY OPENWOP_TRAIN_ADAPTIVE OPENWOP_TRAIN_ONE_SIDED \
  OPENWOP_TRAIN_DELTA_REGATE OPENWOP_CI_EXTRA_SERIAL_LIST OPENWOP_TRAIN_WINDOW_FILE \
  OPENWOP_TRAIN_WINDOW_START OPENWOP_TRAIN_WINDOW_MIN OPENWOP_TRAIN_WINDOW_MAX OPENWOP_TRAIN_PACKETS_FILE
# ADR 1229 D2: merge-train re-gates a red that names no test file once before
# bisecting. This fixture's gate writes no Tracegate packet, so every red here is
# such a red, and the retry would absorb #8's machine red before the integrator
# saw it. The integrator's own re-run logic is what these cases test, so the
# retry is pinned off. BATCH_AUTO_COMPOSED=1 (run at the end) checks the two
# together, with the retry on.
if [ "${BATCH_AUTO_COMPOSED:-0}" = 1 ]; then unset OPENWOP_TRAIN_RETRY_BEFORE_BISECT; else export OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off; fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/batch-auto-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }
PLAN="$ROOT/scripts/lib/batch-auto-plan.mjs"

echo "▶ planner: areas, disjoint-set partition, cap split (unit)"
[ "$(node "$PLAN" area backend/typescript/src/features/crm/routes/x.ts frontend/react/src/features/chat/a.tsx scripts/ci.sh docs/adr/1.md CHANGELOG.md packs/p/index.mjs backend/typescript/src/host/x.ts backend/typescript/package-lock.json | paste -sd' ' -)" \
  = "backend/typescript/src/features/crm frontend/react/src/features/chat scripts docs/adr/1.md CHANGELOG.md packs/p backend/typescript/src/host backend/typescript" ] \
  && ok "each path maps to its area" || bad "areas: $(node "$PLAN" area backend/typescript/src/features/crm/routes/x.ts scripts/ci.sh | paste -sd' ' -)"
out="$(echo '{"cap":25,"prs":[{"number":4,"files":["docs/adr/4.md"]},{"number":1,"files":["backend/typescript/src/features/crm/a.ts"]},{"number":2,"files":["backend/typescript/src/features/crm/b.ts","frontend/react/src/features/chat/b.tsx"]},{"number":3,"files":["frontend/react/src/features/chat/c.tsx"]}]}' | node "$PLAN" plan)"
[ "$(jq -c .subBatches <<< "$out")" = '[[1,2,3],[4]]' ] && ok "overlap is transitive (1~2 by crm, 2~3 by chat); disjoint #4 is alone" || bad "partition: $out"
out="$(jq -cn '{cap:5, prs:[range(1;8) | {number:., files:["CHANGELOG.md"]}]}' | node "$PLAN" plan)"
[ "$(jq -c .subBatches <<< "$out")" = '[[1,2,3,4,5],[6,7]]' ] && ok "a group larger than the cap is cut into chunks of the cap, oldest first" || bad "cap split: $out"
caps="$(for a in "25 red" "12 red" "6 red" "5 red" "25 green" "48 green" "0 green"; do node "$PLAN" cap $a; done | paste -sd' ' -)"
[ "$caps" = "12 6 5 5 30 50 30" ] && ok "the cap halves on red, grows by 5 on green, stays in 5..50 (25 when unset)" || bad "caps: $caps"

# ── the fixture ──────────────────────────────────────────────────────────────
mkdir -p "$TMP/fake/status" "$TMP/bin"
G init -q --bare -b main "$TMP/origin.git"
G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
cd "$TMP/repo"
mkdir -p scripts/lib backend/typescript frontend/react
cp "$ROOT/scripts/merge-train.sh" "$ROOT/scripts/batch.sh" "$ROOT/scripts/factory-switch.sh" "$ROOT/scripts/deploy.sh" scripts/
cp "$ROOT/scripts/lib/train-lock.sh" "$ROOT/scripts/lib/batch-auto-plan.mjs" "$ROOT/scripts/lib/risk-rules.mjs" scripts/lib/
printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh
echo '{}' > backend/typescript/package-lock.json
echo '{}' > frontend/react/package-lock.json
printf '{"version":1,"preset":"openwop"}\n' > hyvemind.json
printf 'node_modules/\n' > .gitignore
echo base > base.txt
G add -A && G commit -qm base && G push -q origin main

pr() { # pr <n> <draft> <labels> <file>… — a PR branch from main adding the files
  local n="$1" draft="$2" labels="$3" f; shift 3
  G checkout -q -b "pr$n" main
  for f in "$@"; do mkdir -p "$(dirname "$f")"; echo "pr$n" > "$f"; done
  G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
  printf 'pr%s\tmain\tOPEN\t%s\t%s\n' "$n" "$draft" "$labels" > "$TMP/fake/pr-$n"
  G checkout -q main
}
sha() { git -C "$TMP/origin.git" rev-parse "refs/heads/pr$1"; }
setstatus() { # setstatus <sha> <context> <state>
  local f="$TMP/fake/status/$1"; touch "$f"
  grep -v "^$2	" "$f" > "$f.t" || true; printf '%s\t%s\n' "$2" "$3" >> "$f.t"; mv "$f.t" "$f"
}
bar() { setstatus "$(sha "$1")" local/pr-bar success; }
push_to() { # push_to <n> — a new commit on pr<n> (a fixer's push)
  G checkout -q "pr$1"; echo "fix $(date +%s%N)" >> "fix$1.txt"; G add -A; G commit -qm "fix pr$1"; G push -q origin "pr$1"; G checkout -q main
}

pr 1 false "" backend/typescript/src/features/crm/a.ts
pr 2 false "" backend/typescript/src/features/crm/b.ts
pr 3 false "" frontend/react/src/features/chat/x.tsx BREAK
printf 'Adds chat x.\n\nSession: fixer-3@hostz\n' > "$TMP/fake/body-3"
pr 4 false "" docs/adr/9999-x.md
pr 5 false hold packs/p5/x.json
pr 6 false "" backend/typescript/package-lock.json
pr 7 true "" packs/p7/x.json
pr 8 false "" packs/m8/x.json MACHINE
pr 9 false "" base.txt
pr 10 false "" docs/adr/10.md
pr 11 false "" backend/typescript/src/features/billing/charge.ts
for n in 1 2 3 5 6 7 8 9 11; do bar "$n"; done
bar 4; push_to 4          # #4's status is on its OLD head only
( echo "main moved" > base.txt && G add base.txt && G commit -qm "main edits base.txt" && G push -q origin main )   # #9 now conflicts

cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
# A fake `gh` over files. $FAKE_DIR/pr-N: head<TAB>base<TAB>state<TAB>draft<TAB>labels(,-joined);
# $FAKE_DIR/body-N: the body; $FAKE_DIR/status/<sha>: context<TAB>state lines.
set -e
opt() { local want="$1"; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
get() { IFS=$'\t' read -r head base state draft labels < "$FAKE_DIR/pr-$1" || true; }
put() { printf '%s\t%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" "$6" > "$FAKE_DIR/pr-$1"; }
obj() {
  get "$1"
  jq -n --argjson number "$1" --arg head "$head" --arg base "$base" --arg state "$state" --argjson draft "${draft:-false}" \
    --arg labels "${labels:-}" --arg oid "$(git -C "$FAKE_ORIGIN" rev-parse "refs/heads/$head")" --arg body "$(cat "$FAKE_DIR/body-$1" 2>/dev/null || true)" \
    '{number:$number, headRefName:$head, baseRefName:$base, state:$state, isDraft:$draft, headRefOid:$oid, body:$body,
      labels:[$labels | split(",")[] | select(length > 0) | {name:.}]}'
}
jqf() { local f; f="$(opt --jq "$@")"; if [ -n "$f" ]; then jq -r "$f"; else cat; fi; }
echo "gh $*" >> "$FAKE_DIR/gh-calls"
case "$1" in
  repo) echo "o/r"; exit 0 ;;
  api)
    s="${2#*commits/}"; s="${s%/status}"
    jq -R -s '{statuses:[split("\n")[] | select(length > 0) | split("\t") | {context:.[0], state:.[1]}]}' "$FAKE_DIR/status/$s" 2>/dev/null \
      | jqf "$@"; exit 0 ;;
  pr) ;;
  *) exit 1 ;;
esac
sub="$2"; shift 2
case "$sub" in
  view) n="$1"; obj "$n" | jqf "$@" ;;
  list)
    b="$(opt --base "$@")"; h="$(opt --head "$@")"
    for f in "$FAKE_DIR"/pr-*; do obj "${f##*-}"; done | jq -s --arg b "$b" --arg h "$h" \
      'sort_by(.number) | map(select(.state == "OPEN" and ($b == "" or .baseRefName == $b) and ($h == "" or .headRefName == $h)))' | jqf "$@" ;;
  edit)
    n="$1"; get "$n"
    nb="$(opt --base "$@")"; add="$(opt --add-label "$@")"
    [ -z "$add" ] || labels="${labels:+$labels,}$add"
    put "$n" "$head" "${nb:-$base}" "$state" "$draft" "$labels" ;;
  merge)
    n="$1"; get "$n"
    want="$(opt --match-head-commit "$@")"
    if [ -n "$want" ] && [ "$want" != "$(git -C "$FAKE_ORIGIN" rev-parse "refs/heads/$head")" ]; then echo "Head branch was modified." >&2; exit 1; fi
    w="$FAKE_DIR/mergewt"; rm -rf "$w"
    git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" checkout -q "$base"
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pull request #$n from t/$head" "origin/$head"
    git -C "$w" push -q origin "$base"
    put "$n" "$head" "$base" MERGED "$draft" "$labels" ;;
  comment) echo "#$1: $(opt --body "$@")" >> "$FAKE_DIR/comments" ;;
esac
FAKE
cat > "$TMP/bin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci") echo "gate $(git rev-parse --short HEAD)" >> "$FAKE_DIR/gates"
    [ ! -f BREAK ] || { echo " FAIL  test/break.test.ts > BREAK is present"; exit 1; }
    if [ -f MACHINE ] && [ ! -f "$FAKE_DIR/machine-seen" ]; then
      touch "$FAKE_DIR/machine-seen"; echo "Error: [vitest-pool]: Timeout waiting for worker to respond"; exit 1
    fi ;;
  "run ci:quick") ;;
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
cat > "$TMP/bin/bus" <<'FAKE'
#!/usr/bin/env bash
# The bus stub: `bus note --to X --re Y -- text` → one JSON line in $FAKE_DIR/notes.
to=""; re=""
while [ $# -gt 0 ]; do case "$1" in note) shift ;; --to) to="$2"; shift 2 ;; --re) re="$2"; shift 2 ;; --) shift; break ;; *) shift ;; esac; done
jq -cn --arg to "$to" --arg re "$re" --arg text "$*" '{kind:"note", to:$to, re:$re, text:$text}' >> "$FAKE_DIR/notes"
FAKE
chmod +x "$TMP/bin/gh" "$TMP/bin/npm" "$TMP/bin/npx" "$TMP/bin/bus"

envrun() { PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" OPENWOP_TRAIN_DIR="$TMP/repo-train" \
  OPENWOP_FACTORY_BUS_CMD="$TMP/bin/bus" OPENWOP_BATCH_NIGHT="${NIGHT:-2026-11-27}" "$@"; }
batch() { ( cd "$TMP/repo" && envrun bash scripts/batch.sh "$@" > "$TMP/out" 2>&1; echo $? ); }
count() { [ -f "$TMP/fake/$1" ] && wc -l < "$TMP/fake/$1" | tr -d ' ' || echo 0; }
files() { git -C "$TMP/repo" fetch -q --prune origin; git -C "$TMP/repo" ls-tree -r --name-only origin/main | tr '\n' ' '; }
ST="$TMP/repo/.git/batch/night/auto-state.json"
PJ="$TMP/repo/.git/batch/night/plan.json"
notes_re() { [ -f "$TMP/fake/notes" ] && jq -c --arg r "$1" 'select(.re == $r)' "$TMP/fake/notes" || true; }

echo "▶ auto --dry-run: status filtering, the review rule, the plan"
rc=$(batch auto night --dry-run)
[ "$rc" = 0 ] && ok "dry run exits 0" || bad "dry run: rc $rc $(tail -5 "$TMP/out")"
[ "$(jq -c '[.ready[].pr]' "$PJ")" = '[1,2,3,8,9]' ] && ok "ready: only open, non-draft PRs whose CURRENT head has local/pr-bar=success" || bad "ready: $(jq -c '.ready' "$PJ")"
why() { jq -r --argjson p "$1" '.skipped[] | select(.pr == $p) | .reason' "$PJ"; }
case "$(why 4)" in "no local/pr-bar=success on its current head"*) ok "#4 (status on an old head only) is passed over";; *) bad "#4: $(why 4)";; esac
case "$(why 10)" in "no local/pr-bar=success"*) ok "#10 (no status) is passed over";; *) bad "#10: $(why 10)";; esac
[ "$(why 5)" = "labelled hold" ] && ok "#5 (hold) is passed over" || bad "#5: $(why 5)"
[ "$(why 7)" = "a draft" ] && ok "#7 (draft) is passed over" || bad "#7: $(why 7)"
case "$(why 11)" in "risky (payments (Stripe, commerce-connect): backend/typescript/src/features/billing/charge.ts) and no local/review=success") ok "#11 (billing, a security area) needs local/review too";; *) bad "#11: $(why 11)";; esac
case "$(why 6)" in "risky (dependencies: backend/typescript/package-lock.json) and no local/review=success") ok "#6 (lockfile) needs local/review and has none";; *) bad "#6: $(why 6)";; esac
[ "$(jq -c .subBatches "$PJ")" = '[[1,2],[3],[8],[9]]' ] && ok "sub-batches by footprint: #1+#2 share crm; #3, #8, #9 alone" || bad "plan: $(jq -c .subBatches "$PJ")"
grep -q 'sub-batch 1: #1 #2  →  scripts/merge-train.sh 1 2' "$TMP/out" && ok "it prints the merge-train command per sub-batch" || bad "no commands: $(cat "$TMP/out")"
[ "$(count gates)" = 0 ] && ok "a dry run gates nothing" || bad "$(count gates) gates in a dry run"
rc=$(batch status night --json)
jq -e '.mode == "auto" and .cap == 25 and .state.night == "2026-11-27" and (.next | test("merge-train.sh 1 2"))' "$TMP/out" >/dev/null && ok "status --json reads the integrator's plan and state" || bad "status --json: rc $rc $(head -c 400 "$TMP/out")"

if [ "${BATCH_AUTO_COMPOSED:-0}" = 1 ]; then
  echo "▶ auto + merge-train's retry before bisect (ADR 1229 D2), composed"
  rc=$(batch auto night)
  [ "$rc" = 0 ] && ok "auto exits 0" || bad "composed auto: rc $rc $(tail -8 "$TMP/out")"
  m="$(files)"
  case "$m" in *packs/m8/x.json*) ok "#8's machine red was absorbed by merge-train's one retry, and #8 landed";; *) bad "#8 is not on main";; esac
  case "$m" in *BREAK*|*chat/x.tsx*) bad "the red #3 reached main";; *) ok "#3 did not reach main";; esac
  [ "$(count gates)" = 5 ] && ok "5 gates: #1+#2, #3 and its retry, #8 and its retry" || bad "$(count gates) gates"
  [ -z "$(notes_re 'fix-request o/r#8')" ] && ok "#8 got no fix request" || bad "#8 got a fix request"
  grep -q "#8's red looks like the machine" "$TMP/out" && bad "the integrator re-ran #8 as well (a double retry)" || ok "...and the integrator did not re-run it a second time"
  [ "$(printf '%s\n' "$(notes_re 'fix-request o/r#3')" | grep -c .)" = 1 ] && ok "#3, red on its retry too, still gets one fix request" || bad "fix requests for #3: $(notes_re 'fix-request o/r#3')"
  [ "$(jq .cap "$ST")" = 20 ] && ok "the cap: 25 → 30 (green) → 15 (red) → 20 (#8 green)" || bad "cap $(jq .cap "$ST"); history $(jq -c .history "$ST")"
  echo; echo "== batch auto (composed): $pass passed, $fail failed =="; [ "$fail" -eq 0 ]; exit
fi

echo "▶ auto: gate sub-batches, fix request for a code red, one re-run for a machine red"
rc=$(batch auto night)
[ "$rc" = 0 ] && ok "auto exits 0 once nothing more is ready" || bad "auto: rc $rc $(tail -8 "$TMP/out")"
m="$(files)"
for f in backend/typescript/src/features/crm/a.ts backend/typescript/src/features/crm/b.ts packs/m8/x.json; do case "$m" in *"$f"*) ok "$f landed";; *) bad "$f is not on main";; esac; done
case "$m" in *BREAK*|*chat/x.tsx*) bad "the red #3 reached main";; *) ok "#3 did not reach main";; esac
[ "$(count gates)" = 4 ] && ok "4 gates: #1+#2, #3, #8 and #8's one re-run (no gate for #9's conflict)" || bad "$(count gates) gates"
fr="$(notes_re 'fix-request o/r#3')"
[ "$(printf '%s\n' "$fr" | grep -c .)" = 1 ] && ok "one fix request for #3" || bad "fix requests for #3: $fr"
jq -e --arg s "$(sha 3)" '.kind == "note" and .to == "fixer-3@hostz" and (.text | contains($s)) and (.text | contains("attempt 1 of 2"))
  and (.text | contains("test/break.test.ts > BREAK is present")) and (.text | test("failure packet red-3-[0-9a-f]{9}-a1 at "))' <<< "$fr" >/dev/null \
  && ok "...to the owner session, with the head sha, the attempt, the packet id/path and the failing test" || bad "fix request text: $fr"
pk="$(ls "$TMP/repo/.git/batch/night"/red-3-*-a1.md 2>/dev/null | head -1)"
[ -n "$pk" ] && grep -q 'BREAK is present' "$pk" && ok "the failure packet is written" || bad "no packet"
[ -z "$(notes_re 'fix-request o/r#8')" ] && ok "the machine-shaped red (#8) got no fix request" || bad "#8 got a fix request: $(notes_re 'fix-request o/r#8')"
grep -q "#8's red looks like the machine" "$TMP/out" && ok "...and was re-run once, alone, and landed" || bad "no machine re-run"
case "$(notes_re 'fix-request o/r#9')" in *Rebase*) ok "#9 (conflict) gets a rebase request, not a gate";; *) bad "#9: $(notes_re 'fix-request o/r#9')";; esac
[ "$(jq -r '.attempts["9"] // 0' "$ST")" = 0 ] && ok "...not counted as a fix attempt" || bad "#9 counted"
[ "$(jq .cap "$ST")" = 15 ] && ok "the cap: 25 → 30 (green) → 15 (red); the machine red left it" || bad "cap $(jq .cap "$ST"); history $(jq -c .history "$ST")"
grep -qE 'secret|token|password' "$TMP/fake/notes" && bad "a note mentions a secret" || ok "no note carries a secret-shaped word"

echo "▶ auto: an unfixed red is not re-gated; a fix push puts it back; the attempt cap"
: > "$TMP/fake/gates"
rc=$(batch auto night)
[ "$rc" = 0 ] && [ "$(count gates)" = 0 ] && ok "nothing re-gated while #3's head is the red one" || bad "rc $rc, $(count gates) gates"
case "$(why 3)" in "red at this head tonight"*) ok "...the plan says why";; *) bad "#3: $(why 3)";; esac
push_to 3; bar 3
setstatus "$(sha 6)" local/review success
rc=$(batch auto night)
[ "$(printf '%s\n' "$(notes_re 'fix-request o/r#3')" | grep -c 'attempt 2 of 2')" = 1 ] && ok "a new red head: fix request attempt 2" || bad "attempt 2: $(notes_re 'fix-request o/r#3')"
[ "$(git -C "$TMP/repo" show origin/main:backend/typescript/package-lock.json)" = pr6 ] && ok "the risky #6 lands once local/review=success" || bad "#6 not on main"
[ "$(jq .cap "$ST")" = 12 ] && ok "the cap: 15 → 7 (#3 red) → 12 (#6 green)" || bad "cap $(jq .cap "$ST")"
push_to 3; bar 3
rc=$(batch auto night)
[ "$(printf '%s\n' "$(notes_re 'fix-request o/r#3')" | grep -c .)" = 2 ] && ok "a third red sends no third fix request" || bad "fix requests: $(notes_re 'fix-request o/r#3')"
cut -f5 "$TMP/fake/pr-3" | grep -q needs-human && ok "...it labels #3 needs-human" || bad "#3 labels: $(cut -f5 "$TMP/fake/pr-3")"
jq -e '.needsHuman == ["3"] and .attempts["3"] == 3' "$ST" >/dev/null && ok "...and records it in the night's state" || bad "state: $(jq -c '{needsHuman,attempts}' "$ST")"
push_to 3; bar 3; : > "$TMP/fake/gates"
rc=$(batch auto night)
[ "$(why 3)" = "needs-human" ] && [ "$(count gates)" = 0 ] && ok "a needs-human PR stays out for the rest of the night" || bad "#3: $(why 3), $(count gates) gates"
cap_before="$(jq .cap "$ST")"
NIGHT=2026-11-28 batch auto night --dry-run >/dev/null
jq -e --argjson c "$cap_before" '.night == "2026-11-28" and .attempts == {} and .cap == $c' "$ST" >/dev/null && [ "$(why 3)" = "needs-human" ] \
  && ok "a new night resets the attempts, keeps the cap, and the label keeps #3 out" || bad "new night: $(jq -c '{night,attempts,cap}' "$ST") #3: $(why 3)"

echo "▶ the off switch (F7)"
SW() { ( cd "$TMP/repo" && envrun bash scripts/factory-switch.sh "$@" > "$TMP/out" 2>&1; echo $? ); }
[ "$(SW status)" = 0 ] && grep -q 'factory: running' "$TMP/out" && ok "status: running (exit 0)" || bad "status: $(cat "$TMP/out")"
[ "$(SW pause --reason "user is reviewing the night")" = 0 ] && [ -f "$TMP/repo/.git/factory/paused" ] && ok "pause writes the flag under the git common dir" || bad "pause: $(cat "$TMP/out")"
case "$(notes_re 'factory paused')" in *'"to":"*"'*'user is reviewing the night'*'Not a freeze'*) ok "...and announces it on the bus, saying it is not a freeze";; *) bad "pause note: $(notes_re 'factory paused')";; esac
[ "$(SW status)" = 3 ] && grep -q 'PAUSED (by: .*reason: user is reviewing the night)' "$TMP/out" && ok "status: PAUSED with who, when and why (exit 3)" || bad "status: $(cat "$TMP/out")"
: > "$TMP/fake/gates"; rm -f "$PJ"
rc=$(batch auto night)
[ "$rc" = 3 ] && grep -q "PAUSED by the user's off switch" "$TMP/out" && grep -q 'batch.sh auto will not run' "$TMP/out" && ok "batch.sh auto refuses while paused, saying so" || bad "auto paused: rc $rc $(cat "$TMP/out")"
[ ! -f "$PJ" ] && [ "$(count gates)" = 0 ] && ok "...before planning or gating anything" || bad "it planned or gated while paused"
rc=$(batch close night)
[ "$rc" = 3 ] && grep -q 'batch.sh close will not run' "$TMP/out" && ok "batch.sh close refuses while paused" || bad "close paused: rc $rc $(cat "$TMP/out")"
rc=$( cd "$TMP/repo" && envrun bash scripts/deploy.sh > "$TMP/out" 2>&1; echo $? )
[ "$rc" = 3 ] && grep -q 'deploy.sh will not run' "$TMP/out" && ok "deploy.sh refuses while paused, before reading deploy.env" || bad "deploy paused: rc $rc $(cat "$TMP/out")"
[ "$(SW resume)" = 0 ] && [ ! -f "$TMP/repo/.git/factory/paused" ] && [ -n "$(notes_re 'factory resumed')" ] && ok "resume clears the flag and announces it" || bad "resume: $(cat "$TMP/out")"
rc=$( cd "$TMP/repo" && envrun bash scripts/deploy.sh > "$TMP/out" 2>&1; echo $? )
[ "$rc" = 2 ] && grep -q 'deploy.env not found' "$TMP/out" && ok "resumed, deploy.sh gets past the switch (to its own config check)" || bad "deploy resumed: rc $rc $(cat "$TMP/out")"
[ "$(batch auto night --dry-run)" = 0 ] && ok "resumed, auto runs again" || bad "auto after resume: $(tail -3 "$TMP/out")"

echo "▶ the composed run (merge-train's ADR 1229 retry on)"
if BATCH_AUTO_COMPOSED=1 bash "$ROOT/scripts/test-batch-auto.sh" > "$TMP/composed.out" 2>&1; then ok "composed: $(tail -1 "$TMP/composed.out")"; else bad "composed: $(grep -E '✗|passed,' "$TMP/composed.out" | tr '\n' ' ')"; fi

echo
echo "== batch auto: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
