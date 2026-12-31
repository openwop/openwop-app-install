#!/usr/bin/env bash
# Behaviour test: drain-backlog.sh launches no train while main is red.
#
# MEASURED 2026-12-01: main was red (new tar advisories reddened check-audit) and
# the drain launched 40 trains that failed within minutes, parking their PRs in
# drain-red.tsv for a fault none of them caused. The drain now runs the repo's
# quick checks on bare origin/main first (scripts/drain-main-health.sh). This test
# drives the REAL drain-backlog.sh and drain-main-health.sh against a throwaway
# repo, with a stub `npm` (red while $TMP/main-red exists), a recording
# merge-train, a fake `gh` and a fake `gcloud` that captures what the release bus
# publishes. It proves:
#   red main   → no train launched, no PR parked, ONE bus note naming the step;
#   same sha   → the verdict is cached (no second check, no second note);
#   new tip    → re-checked; green → the train is launched;
#   green sha  → cached too; an expired TTL re-checks;
#   gated tree → a main whose TREE a green train landed is not re-checked; an
#                ungated, different-tree, stale or switched-off record is (ADR 1230 D1);
#   unfit Mac  → the machine preflight fails: nothing launched, ONE note, one
#                "cleared" note when it passes again (ADR 1230 D2).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/drain-health.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }

# ── a throwaway repo whose merge-train only records that it ran ─────────────
mkdir -p "$TMP/origin.git"; G init -q --bare -b main "$TMP/origin.git"
G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
(
  cd "$TMP/repo" || exit 1
  mkdir -p scripts
  # With $TMP/train-lands present it also LANDS a commit and prints merge-train.sh's
  # own tree-check line, as a green train does (ADR 1230 D1).
  cat > scripts/merge-train.sh <<EOF
#!/usr/bin/env bash
echo "TRAIN \$*" >> "$TMP/train-called"
echo "\${OPENWOP_REMOTE_GATE:-unset}" >> "$TMP/train-remote"
# With $TMP/train-remote-red present and the remote gate on, it is RED on the remote
# gate for its whole batch, as merge-train.sh is (ADR 0863 D9 P6); locally it is green.
if [ -e "$TMP/train-remote-red" ] && [ "\${OPENWOP_REMOTE_GATE:-0}" = 1 ]; then
  echo "merge-train: the train is RED on the remote gate for #\$*. Nothing of it was merged."
  echo "merge-train: RED, left open: \$(for a in "\$@"; do case "\$a" in [0-9]*) printf '#%s ' "\$a" ;; esac; done)"
  exit 1
fi
# With $TMP/train-whole-red present it leaves its WHOLE batch open and prints the
# failing files, as merge-train.sh does on a red main (ADR 1253 D6).
if [ -e "$TMP/train-whole-red" ]; then
  echo "merge-train: failing files: backend/typescript/test/x.test.ts"
  echo "merge-train: RED, left open: \$(for a in "\$@"; do case "\$a" in [0-9]*) printf '#%s ' "\$a" ;; esac; done)"
  exit 1
fi
if [ -e "$TMP/train-lands" ]; then
  date +%s%N > landed.txt
  git -c user.email=t@t -c user.name=t add landed.txt && git -c user.email=t@t -c user.name=t commit -qm landed && git push -q origin HEAD:main
  printf '\n\033[1m▶ %s\033[0m\n' "merged 1 PR(s); main is \$(git rev-parse --short HEAD) and its tree is the tree that was gated"
fi
exit 0
EOF
  chmod +x scripts/merge-train.sh; echo base > base.txt
  G add -A && G commit -qm base && G push -q origin main
  git remote set-head origin main >/dev/null 2>&1
)

mkdir -p "$TMP/bin" "$TMP/bus" "$TMP/home/.config/openwop"
# `npm run ci:quick` is the check. Red while $TMP/main-red exists, printing a
# ci.sh-shaped step header first so the failing step can be named.
cat > "$TMP/bin/npm" <<EOF
#!/usr/bin/env bash
if [ "\$*" = "run ci:quick" ]; then
  echo "\$(git rev-parse HEAD)" >> "$TMP/npm-calls"
  printf '\n\033[1m▶ %s\033[0m \033[2m[+3s]\033[0m\n' "backend: npm audit (check-audit)"
  if [ -e "$TMP/main-red" ]; then echo "tar: 2 high severity vulnerabilities"; exit 1; fi
  echo "quick checks green"; exit 0
fi
exit 0
EOF
cat > "$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
JSON='[{"number":3,"mergeable":"MERGEABLE","changedFiles":2,"baseRefName":"main","isDraft":false,"headRefOid":"aaa3","files":[{"path":"backend/typescript/src/a.ts"}]},{"number":5,"mergeable":"MERGEABLE","changedFiles":9,"baseRefName":"main","isDraft":false,"headRefOid":"aaa5","files":[{"path":"backend/typescript/src/z.ts"}]}]'
case "$*" in
  *"pr list"*)
    jqexpr=""; prev=""
    for a in "$@"; do [ "$prev" = "--jq" ] && jqexpr="$a"; prev="$a"; done
    if [ -n "$jqexpr" ]; then printf '%s' "$JSON" | jq -r "$jqexpr"; else printf '%s' "$JSON"; fi ;;
  *"pr view"*) echo "aaa3" ;;
  *) exit 0 ;;
esac
EOF
# The release bus writes with `gcloud storage cp <file> gs://…/events/<name>`: keep the body.
cat > "$TMP/bin/gcloud" <<EOF
#!/usr/bin/env bash
if [ "\$1" = storage ] && [ "\$2" = cp ]; then cp "\$3" "$TMP/bus/\$(basename "\$4")"; exit 0; fi
exit 1
EOF
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"
# A passthrough heavy slot (the real one queues on the machine's live slot).
# It records each owner and the class it was asked for.
printf '#!/usr/bin/env bash\necho "$1 ${OPENWOP_HEAVY_CLASS:-}" >> "%s/heavy-calls"\nshift\n[ "$1" = -- ] && shift\nexec "$@"\n' "$TMP" > "$TMP/heavy"
chmod +x "$TMP/heavy"

export HOME="$TMP/home"
export OPENWOP_HEAVY="$TMP/heavy"
export OPENWOP_NIGHT_CONFIG="$TMP/repos"
export OPENWOP_DRAIN_LOGS="$TMP/reports"
export OPENWOP_RELEASE_ENV="$TMP/no-such-env"
export OPENWOP_MAIN_HEALTH_WT="$TMP/health-wt"
export OPENWOP_DRAIN_PER_REPO=1
export OPENWOP_RELEASE_BUS_BUCKET=test-bucket
# A caller's config dir or log dir would point the helpers at the real ~/.config.
unset OPENWOP_CFG_DIR OPENWOP_LOG_DIR OPENWOP_RELEASE_BUS OPENWOP_DRAIN_SKIP OPENWOP_DRAIN_NEVER OPENWOP_DRAIN_MAIN_HEALTH_TTL_H OPENWOP_DRAIN_SKIP_GATED
# The machine preflight is driven by a stub here (case 8); the real one reads this Mac.
export OPENWOP_PREFLIGHT_MACHINE_CMD="bash $TMP/preflight"
# Unfit (xcode) while $TMP/unfit exists; the per-repo `--only docker` ask is always fit.
printf '#!/usr/bin/env bash\ncase " $* " in *" --only docker "*) echo fit; exit 0 ;; esac\n[ -e "%s/unfit" ] && { cat "%s/unfit"; echo "preflight-machine: FAILED xcode"; exit 1; }\necho fit\n' "$TMP" "$TMP" > "$TMP/preflight"
printf 'demo=%s\n' "$TMP/repo" > "$TMP/repos"

drain() { bash "$ROOT/scripts/drain-backlog.sh" --repo demo > "$TMP/out" 2>&1; }
count() { if [ -r "$1" ]; then wc -l < "$1" | tr -d ' '; else echo 0; fi; }
# Only the drain's main-red notes: bus-queue.sh also publishes (to the fake bus).
notes() { grep -l '"re":"main-red ' "$TMP/bus"/* 2>/dev/null | wc -l | tr -d ' '; }
parked() { count "$TMP/reports/drain-red.tsv"; }

echo "drain: no train while main is red"

# 1. Red main: no train, nothing parked, one note naming the failing step.
touch "$TMP/main-red"
SHA1="$(git -C "$TMP/repo" rev-parse origin/main)"
drain
[ "$(count "$TMP/train-called")" = 0 ] && ok "red main → no train launched" || bad "red main → no train launched ($(cat "$TMP/train-called"))"
[ "$(parked)" = 0 ] && ok "red main → no PR parked in drain-red.tsv" || bad "red main → no PR parked ($(cat "$TMP/reports/drain-red.tsv"))"
[ "$(notes)" = 1 ] && ok "red main → one bus note" || bad "red main → one bus note (got $(notes)); out: $(tail -5 "$TMP/out")"
n="$(grep -l '"re":"main-red ' "$TMP/bus"/* 2>/dev/null | head -1)"
if [ -n "$n" ] && grep -q "\"re\":\"main-red demo $SHA1\"" "$n" && grep -q 'check-audit' "$n" && grep -q '"to":"\*"' "$n"; then
  ok "the note is re 'main-red demo <sha>', to everyone, and names the failing step"
else bad "the note's re/to/step (note: $(cat "$n" 2>/dev/null))"; fi
grep -q "is RED on the quick checks" "$TMP/out" && ok "the log says main is RED" || bad "the log says main is RED — got: $(tail -3 "$TMP/out")"
[ "$(count "$TMP/npm-calls")" = 1 ] && ok "the check ran on $(cut -c1-9 <<<"$SHA1") once" || bad "the check ran once (got $(count "$TMP/npm-calls"))"
grep -qx "$SHA1" "$TMP/npm-calls" && ok "the check ran on bare origin/main's tip" || bad "the check ran on origin/main's tip ($(cat "$TMP/npm-calls"))"

# 2. Same sha: cached. No second check, no second note, still no train.
drain
[ "$(count "$TMP/npm-calls")" = 1 ] && ok "same red sha → cached, not re-checked" || bad "same red sha → cached (checks: $(count "$TMP/npm-calls"))"
[ "$(notes)" = 1 ] && ok "same red sha → no second note" || bad "same red sha → no second note (got $(notes))"
[ "$(count "$TMP/train-called")" = 0 ] && ok "same red sha → still no train" || bad "same red sha → still no train"

# 3. Main's tip changes and is green: re-checked, and the train launches.
rm -f "$TMP/main-red"
( cd "$TMP/repo" && echo fix > fix.txt && G add fix.txt && G commit -qm fix && G push -q origin main )
SHA2="$(git -C "$TMP/repo" rev-parse HEAD)"
drain
[ "$(count "$TMP/npm-calls")" = 2 ] && grep -qx "$SHA2" "$TMP/npm-calls" && ok "new main tip → re-checked" || bad "new main tip → re-checked ($(cat "$TMP/npm-calls"))"
[ "$(count "$TMP/train-called")" = 1 ] && ok "green main → the train is launched ($(cat "$TMP/train-called"))" || bad "green main → train launched; out: $(tail -5 "$TMP/out")"
[ "$(parked)" = 0 ] && ok "green train → nothing parked" || bad "green train → nothing parked"
# The check queues as a train, not as `health` (the slot's last class): as `health` it
# waited up to 1 h 36 m before each train, and once 4 h (2026-12-28).
grep -q 'main-health train$' "$TMP/heavy-calls" && ! grep -q 'main-health $' "$TMP/heavy-calls" \
  && ok "the main-health check queues in the slot as a train" || bad "main-health class (calls: $(grep main-health "$TMP/heavy-calls" | sort -u))"

# 4. Same green sha: cached, the train launches without a second check.
drain
[ "$(count "$TMP/npm-calls")" = 2 ] && ok "same green sha → cached, not re-checked" || bad "same green sha → cached (checks: $(count "$TMP/npm-calls"))"
[ "$(count "$TMP/train-called")" = 2 ] && ok "same green sha → train launched again" || bad "same green sha → train launched again"
[ -n "$(awk -F'\t' -v s="$SHA2" '$1==s && $2=="green"' "$TMP/reports/main-health/demo.tsv")" ] && ok "the verdict is cached per sha in main-health/demo.tsv" || bad "verdict row in main-health/demo.tsv"

# 5. An expired verdict is re-checked (npm audit can turn red on an unchanged sha).
OPENWOP_DRAIN_MAIN_HEALTH_TTL_H=0 drain
[ "$(count "$TMP/npm-calls")" = 3 ] && ok "TTL expired → re-checked" || bad "TTL expired → re-checked (checks: $(count "$TMP/npm-calls"))"

# 6. A check that cannot run (heavy gave up: 75) launches nothing and caches nothing.
printf '#!/usr/bin/env bash\ncase "$1" in *main-health*) exit 75 ;; esac\nshift\n[ "$1" = -- ] && shift\nexec "$@"\n' > "$TMP/heavy"
( cd "$TMP/repo" && echo more > more.txt && G add more.txt && G commit -qm more && G push -q origin main )
SHA3="$(git -C "$TMP/repo" rev-parse HEAD)"
before="$(count "$TMP/train-called")"
drain
[ "$(count "$TMP/train-called")" = "$before" ] && ok "unchecked main → no train" || bad "unchecked main → no train"
grep -q "^$SHA3" "$TMP/reports/main-health/demo.tsv" && bad "unchecked main → nothing cached" || ok "unchecked main → nothing cached"
[ "$(notes)" = 1 ] && ok "unchecked main → no red note" || bad "unchecked main → no red note (got $(notes))"

# 7. ADR 1230 D1 — a main whose TREE a train just gated green is not re-checked.
printf '#!/usr/bin/env bash\nshift\n[ "$1" = -- ] && shift\nexec "$@"\n' > "$TMP/heavy"
touch "$TMP/train-lands"
drain   # SHA3 is unchecked: checked now, then the train lands a commit
rm -f "$TMP/train-lands"
git -C "$TMP/repo" fetch -q origin
SHA4="$(git -C "$TMP/repo" rev-parse origin/main)"
[ "$SHA4" != "$SHA3" ] && ok "the green train landed ${SHA4:0:9}" || bad "the stub train landed nothing"
calls="$(count "$TMP/npm-calls")"; trains="$(count "$TMP/train-called")"
drain
[ "$(count "$TMP/npm-calls")" = "$calls" ] && ok "main's tree passed the train's gate → quick check skipped" || bad "gated tree → skipped (npm ran on $(tail -1 "$TMP/npm-calls"))"
grep -q "already passed a full gate" "$TMP/out" && ok "the log names the gate that covers it" || bad "the log names the gate: $(tail -3 "$TMP/out")"
[ "$(count "$TMP/train-called")" = $((trains+1)) ] && ok "…and the next train launches" || bad "the next train launches"
[ -n "$(awk -F'\t' -v t="$(git -C "$TMP/repo" rev-parse "$SHA4^{tree}")" '$1=="demo" && $2==t' "$TMP/reports/main-health/gated-trees.tsv" 2>/dev/null)" ] \
  && ok "the drain recorded the landed tree in gated-trees.tsv" || bad "gated-trees.tsv row for ${SHA4:0:9}"

# 7b. Main moves to a tree no gate saw → the check runs.
( cd "$TMP/repo" && git pull -q origin main && echo hand > hand.txt && G add hand.txt && G commit -qm hand && G push -q origin main )
SHA5="$(git -C "$TMP/repo" rev-parse HEAD)"
drain
grep -qx "$SHA5" "$TMP/npm-calls" && ok "an ungated tree on main → checked" || bad "ungated tree → checked ($(tail -2 "$TMP/npm-calls"))"

# 7c. A log naming a gated commit whose tree is NOT main's tree is not evidence.
( cd "$TMP/repo" && echo more2 > more2.txt && G add more2.txt && G commit -qm more2 && G push -q origin main )
SHA6="$(git -C "$TMP/repo" rev-parse HEAD)"
printf '▶ merged 1 PR(s); main is %s and its tree is the tree that was gated\n' "$(git -C "$TMP/repo" rev-parse --short "$SHA5")" > "$TMP/reports/rm-demo-forged.log"
drain
grep -qx "$SHA6" "$TMP/npm-calls" && ok "a gate line for a different tree → still checked" || bad "different tree → checked"

# 7d. An RM train's log (not the drain's record) covers main when the tree matches…
( cd "$TMP/repo" && echo rm > rm.txt && G add rm.txt && G commit -qm rm && G push -q origin main )
SHA7="$(git -C "$TMP/repo" rev-parse HEAD)"
printf '\033[1m▶ merged 2 PR(s); main is %s and its tree is the tree that was gated\033[0m\n' "$(git -C "$TMP/repo" rev-parse --short "$SHA7")" > "$TMP/reports/rm-demo-train.log"
calls="$(count "$TMP/npm-calls")"
OPENWOP_DRAIN_SKIP_GATED=0 drain
[ "$(count "$TMP/npm-calls")" = $((calls+1)) ] && ok "OPENWOP_DRAIN_SKIP_GATED=0 → checked anyway" || bad "the off switch → checked"
( cd "$TMP/repo" && echo rm2 > rm2.txt && G add rm2.txt && G commit -qm rm2 && G push -q origin main )
SHA8="$(git -C "$TMP/repo" rev-parse HEAD)"
printf '\033[1m▶ merged 2 PR(s); main is %s and its tree is the tree that was gated\033[0m\n' "$(git -C "$TMP/repo" rev-parse --short "$SHA8")" >> "$TMP/reports/rm-demo-train.log"
calls="$(count "$TMP/npm-calls")"
drain
[ "$(count "$TMP/npm-calls")" = "$calls" ] && ok "a release manager's train log covers main's tree → skipped" || bad "RM train log → skipped"
# …but an APPENDING log is not evidence: the drain's own drain-<stamp>.log and
# drain-launchd.log copy the landing line and stay fresh while the loop runs, so a
# days-old gate would ride their mtime past the TTL (review-lane BLOCK on #6608).
for appender in drain-20200101T000000Z.log drain-launchd.log; do
  ( cd "$TMP/repo" && echo "$appender" > "app-$appender.txt" && G add -A && G commit -qm "$appender" && G push -q origin main )
  SHAA="$(git -C "$TMP/repo" rev-parse HEAD)"
  printf '    \033[1m▶ merged 1 PR(s); main is %s and its tree is the tree that was gated\033[0m\n' "$(git -C "$TMP/repo" rev-parse --short "$SHAA")" >> "$TMP/reports/$appender"
  drain
  grep -qx "$SHAA" "$TMP/npm-calls" && ok "a landing line copied into $appender → still checked" || bad "$appender is not gate evidence (npm did not run on ${SHAA:0:9})"
done
# …and not once it is older than the TTL.
( cd "$TMP/repo" && echo rm3 > rm3.txt && G add rm3.txt && G commit -qm rm3 && G push -q origin main )
SHA9="$(git -C "$TMP/repo" rev-parse HEAD)"
printf '▶ merged 1 PR(s); main is %s and its tree is the tree that was gated\n' "$(git -C "$TMP/repo" rev-parse --short "$SHA9")" > "$TMP/reports/rm-demo-old.log"
touch -t 202001010000 "$TMP/reports/rm-demo-old.log"
drain
grep -qx "$SHA9" "$TMP/npm-calls" && ok "a gate log older than the TTL → checked" || bad "stale gate log → checked"

# 8. ADR 1230 D2 — an unfit machine launches nothing, notes once, and clears once.
( cd "$TMP/repo" && echo pf > pf.txt && G add pf.txt && G commit -qm pf && G push -q origin main )
printf '  ✗ xcode: /usr/bin/git refuses to run until the Xcode licence is accepted — fix: the user runs: sudo xcodebuild -license accept\n' > "$TMP/unfit"
calls="$(count "$TMP/npm-calls")"; trains="$(count "$TMP/train-called")"
pfnotes() { grep -l '"re":"machine-preflight ' "$TMP/bus"/* 2>/dev/null | wc -l | tr -d ' '; }
drain; rc=$?
[ "$(count "$TMP/npm-calls")" = "$calls" ] && [ "$(count "$TMP/train-called")" = "$trains" ] && ok "unfit machine → no main-health check and no train" || bad "unfit machine → nothing launched"
[ "$rc" = 4 ] && ok "unfit machine → the pass exits 4" || bad "unfit machine → exit 4 (got $rc)"
[ "$(pfnotes)" = 1 ] && grep -q 'xcodebuild -license accept' "$(grep -l '"re":"machine-preflight ' "$TMP/bus"/* | head -1)" \
  && ok "unfit machine → one bus note naming the fix" || bad "one preflight note (got $(pfnotes))"
drain
[ "$(pfnotes)" = 1 ] && ok "still unfit → no second note" || bad "still unfit → no second note (got $(pfnotes))"
rm -f "$TMP/unfit"
drain
[ "$(pfnotes)" = 2 ] && ok "fit again → one 'cleared' note" || bad "fit again → cleared note (got $(pfnotes))"
[ "$(count "$TMP/train-called")" = $((trains+1)) ] && ok "fit again → the train launches" || bad "fit again → train launches"

# 9. ADR 1253 D6 — a train that leaves its WHOLE batch open on a main the quick
# checks call green: ONE note naming the failing files and the open PRs that change
# what those tests load. #3 changes a.ts, which x.test.ts loaded; #5 does not.
( cd "$TMP/repo" && echo fx > fx.txt && G add fx.txt && G commit -qm fx && G push -q origin main )
SHAF="$(git -C "$TMP/repo" rev-parse HEAD)"
node -e '
  const fs=require("fs"),p=require("path"),c=require("crypto"),z=require("zlib");
  const [led,file,base]=process.argv.slice(1); const mods=[file,"backend/typescript/src/a.ts"];
  const blob=c.createHash("sha256").update(JSON.stringify(mods)).digest("hex");
  fs.mkdirSync(p.join(led,"blobs"),{recursive:true}); fs.writeFileSync(p.join(led,"blobs",blob+".json.gz"),z.gzipSync(JSON.stringify(mods)));
  const d=p.join(led,"fp","backend",c.createHash("sha256").update(file).digest("hex").slice(0,32)); fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync(p.join(d,base+".json.gz"),z.gzipSync(JSON.stringify({testFile:file,commit:base,recordedAt:new Date().toISOString(),loaded:blob})));
' "$TMP/repo/.git/tracegate" backend/typescript/test/x.test.ts "$SHAF"
touch "$TMP/train-whole-red"
fixnotes() { grep -l '"re":"main-red-full demo"' "$TMP/bus"/* 2>/dev/null | wc -l | tr -d ' '; }
drain
[ "$(parked)" = 0 ] && ok "whole batch left open → nothing parked" || bad "whole batch left open → nothing parked ($(cat "$TMP/reports/drain-red.tsv"))"
[ "$(fixnotes)" = 1 ] && ok "whole batch left open → one fix-candidates note" || bad "one fix-candidates note (got $(fixnotes)); out: $(grep -E 'failing files|fix|touch' "$TMP/out" | tail -3)"
fn="$(grep -l '"re":"main-red-full demo"' "$TMP/bus"/* 2>/dev/null | head -1)"
if [ -n "$fn" ] && grep -q 'x.test.ts' "$fn" && grep -q 'load or read: #3' "$fn" && ! grep -q '#5' "$fn" && grep -q "${SHAF:0:12}" "$fn"; then
  ok "...it names main's sha, the failing file, and #3 (changes what it loaded), not #5"
else bad "...the note's content: $(cat "$fn" 2>/dev/null)"; fi
grep -qE '"text":"[^"]*\b(ready|void|hold|rebase)\b' "$fn" 2>/dev/null && bad "...its text has a word bus-actions.sh acts on" || ok "...and no word bus-actions.sh would act on"
drain
[ "$(fixnotes)" = 1 ] && ok "same main sha → no second fix-candidates note" || bad "same main sha → no second note (got $(fixnotes))"
( cd "$TMP/repo" && echo fy > fy.txt && G add fy.txt && G commit -qm fy && G push -q origin main )
OPENWOP_DRAIN_FIXERS=off drain
[ "$(fixnotes)" = 1 ] && ok "OPENWOP_DRAIN_FIXERS=off → no note" || bad "OPENWOP_DRAIN_FIXERS=off → no note (got $(fixnotes))"
rm -f "$TMP/train-whole-red"

# 10. ADR 0863 D9 P6 — a several-PR train RED on the remote gate VM (which does not
# bisect) is re-run once locally, where it can bisect; it is not read as a machine red.
( cd "$TMP/repo" && echo fz > fz.txt && G add fz.txt && G commit -qm fz && G push -q origin main )
printf '#!/usr/bin/env bash\necho "$1 ${OPENWOP_HEAVY_CLASS:-}" >> "%s/heavy-calls"\nshift\n[ "$1" = -- ] && shift\nexec "$@"\n' "$TMP" > "$TMP/heavy"
touch "$TMP/train-remote-red"; : > "$TMP/train-remote"; : > "$TMP/heavy-calls"
OPENWOP_DRAIN_REMOTE_GATE=demo drain
[ "$(tr '\n' ' ' < "$TMP/train-remote")" = "1 0 " ] && ok "remote red on a 2-PR train → re-run once with the remote gate off" \
  || bad "remote red → one local re-run (remote flags per run: $(tr '\n' ' ' < "$TMP/train-remote"); out: $(tail -4 "$TMP/out"))"
grep -q 're-running the same train locally' "$TMP/out" && ok "...and the log says why" || bad "...the log says why"
grep -q 'the whole batch was left open' "$TMP/out" && bad "...the remote red was read as a machine red" || ok "...and it is not read as a machine red"
# The remote attempt does not hold the Mac's slot; the local re-run does (one slot call).
[ "$(grep -c '^drain:demo ' "$TMP/heavy-calls")" = 1 ] && ok "the remote train ran outside the slot; only the local re-run took it" \
  || bad "slot calls for the train: $(grep -c '^drain:demo ' "$TMP/heavy-calls") (want 1: $(tr '\n' ';' < "$TMP/heavy-calls"))"
rm -f "$TMP/train-remote-red"
# The VM is per repo: a repo not named in OPENWOP_DRAIN_REMOTE_GATE gates locally,
# even with a machine-wide OPENWOP_REMOTE_GATE=1 in the drain's environment.
: > "$TMP/train-remote"
OPENWOP_REMOTE_GATE=1 OPENWOP_DRAIN_REMOTE_GATE=other drain
[ "$(tr '\n' ' ' < "$TMP/train-remote")" = "0 " ] && ok "a repo not named for the remote gate trains locally" \
  || bad "unnamed repo → local (flags: $(tr '\n' ' ' < "$TMP/train-remote"))"

echo
if [ "$fail" -eq 0 ]; then echo "drain main-health: ${pass}/${pass} passed"; else echo "drain main-health: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
