#!/usr/bin/env bash
# Behaviour test for "ready before train" (2026-11-30): the Tracegate daemon's
# pre-gate VERDICT ledger and scripts/train-ready.mjs, which reads it.
# merge-train.sh's OPENWOP_TRAIN_REQUIRE_READY arms live in
# test-merge-train-bisect.sh, beside the rest of that script's fixture.
#
# Offline: a fake `gh` on PATH, throwaway ledgers, and a fake vitest for the
# daemon's own run_lane. It never touches the real ledger or the network.
#
# Sabotage-witnessed (2026-11-30): against origin/main's tracegate-daemon.sh
# every daemon arm is red (no pregate-verdicts.tsv is written); a selector that
# ignores train-red-heads.tsv, or reads daemon-done.tsv as a green verdict,
# reds the arms that say so.
# No -e: every assertion is `<test>; check "…" $?`, and a failing test must be
# reported as ✗, not end the script before the summary.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/train-ready.XXXXXX")"
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
check() { if [ "$2" -eq 0 ]; then printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); else printf '  \033[31m✗\033[0m %s\n     %s\n' "$1" "${3:-}"; fail=$((fail + 1)); fi; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
hours_ago() { date -u -v-"$1"H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "$1 hours ago" +%Y-%m-%dT%H:%M:%SZ; }

A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
C=cccccccccccccccccccccccccccccccccccccccc
D=dddddddddddddddddddddddddddddddddddddddd
E=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
F=ffffffffffffffffffffffffffffffffffffffff
OLD=1111111111111111111111111111111111111111

# ── the selector ─────────────────────────────────────────────────────────────
mkdir -p "$T/bin" "$T/ledger"
cat > "$T/bin/gh" <<'FAKE'
#!/usr/bin/env bash
[ "${FAKE_GH_FAIL:-0}" = 1 ] && { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
cat "$FAKE_PRS"
FAKE
chmod +x "$T/bin/gh"
# PR 1/2: green verdicts (2 is the smaller); 3: red verdict; 4: conflict verdict;
# 5: green verdict BUT a train named this head red; 6: done-only (pre-verdict era);
# 7: attempted only; 8: green verdict for an OLD head; 9: green but 80 h old;
# 10: draft; 11: CONFLICTING; 12: a posted check failed; 13: nothing at all.
cat > "$T/prs.json" <<JSON
[
 {"number":1,"headRefOid":"$A","isDraft":false,"mergeable":"MERGEABLE","additions":400,"deletions":100,"statusCheckRollup":[],"title":"one"},
 {"number":2,"headRefOid":"$B","isDraft":false,"mergeable":"MERGEABLE","additions":5,"deletions":5,"statusCheckRollup":[],"title":"two"},
 {"number":3,"headRefOid":"$C","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"three"},
 {"number":4,"headRefOid":"$D","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"four"},
 {"number":5,"headRefOid":"$E","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"five"},
 {"number":6,"headRefOid":"$F","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"six"},
 {"number":7,"headRefOid":"7777777777777777777777777777777777777777","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"seven"},
 {"number":8,"headRefOid":"8888888888888888888888888888888888888888","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"eight"},
 {"number":9,"headRefOid":"9999999999999999999999999999999999999999","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"nine"},
 {"number":10,"headRefOid":"1010101010101010101010101010101010101010","isDraft":true,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[],"title":"ten"},
 {"number":11,"headRefOid":"1111111111111111111111111111111111111112","isDraft":false,"mergeable":"CONFLICTING","additions":1,"deletions":0,"statusCheckRollup":[],"title":"eleven"},
 {"number":12,"headRefOid":"1212121212121212121212121212121212121212","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[{"context":"lint","state":"FAILURE"}],"title":"twelve"},
 {"number":13,"headRefOid":"1313131313131313131313131313131313131313","isDraft":false,"mergeable":"MERGEABLE","additions":1,"deletions":0,"statusCheckRollup":[{"name":"ci","conclusion":"SUCCESS"}],"title":"thirteen"}
]
JSON
V="$T/ledger/pregate-verdicts.tsv"
{
  printf '%s\t1\t%s\tabc123abc123\tgreen\tgreen\tgreen\t-\n' "$(now)" "$A"
  printf '%s\t2\t%s\tabc123abc123\tgreen\tgreen\tgreen\t-\n' "$(now)" "$B"
  printf '%s\t3\t%s\tabc123abc123\tred\tRED\tgreen\tbackend/typescript/test/x.test.ts\n' "$(now)" "$C"
  printf '%s\t4\t%s\tabc123abc123\tconflict\t-\t-\t-\n' "$(now)" "$D"
  printf '%s\t5\t%s\tabc123abc123\tgreen\tgreen\tgreen\t-\n' "$(now)" "$E"
  printf '%s\t8\t%s\tabc123abc123\tgreen\tgreen\tgreen\t-\n' "$(now)" "$OLD"
  printf '%s\t9\t9999999999999999999999999999999999999999\tabc123abc123\tgreen\tgreen\tgreen\t-\n' "$(hours_ago 80)"
} > "$V"
printf '%s\t6\t%s\n' "$(now)" "$F" > "$T/ledger/daemon-done.tsv"
printf '%s\t7\t7777777777777777777777777777777777777777\n' "$(now)" > "$T/ledger/daemon-attempts.tsv"
printf '5\t%s\t%s\n' "$E" "$(now)" > "$T/red-heads.tsv"
sel() { PATH="$T/bin:$PATH" FAKE_PRS="$T/prs.json" OPENWOP_TRACEGATE_LEDGER="$T/ledger" OPENWOP_TRAIN_RED_LEDGER="$T/red-heads.tsv" \
          node "$ROOT/scripts/train-ready.mjs" "$@"; }
cls() { awk -F'\t' -v p="$1" '$1==p {print $2}' "$T/tsv"; }
why() { awk -F'\t' -v p="$1" '$1==p {print $3}' "$T/tsv"; }

echo "▶ train-ready: classification"
sel --tsv > "$T/tsv"
[ "$(cls 1)$(cls 2)" = READYREADY ]; check "a head with a green pre-gate verdict is READY" $? "$(cat "$T/tsv")"
[ "$(cls 3)" = RED ] && why 3 | grep -q 'backend RED.*x.test.ts'; check "a red pre-gate verdict is RED and names the failing file" $? "$(why 3)"
[ "$(cls 4)" = RED ] && why 4 | grep -q 'did not merge cleanly'; check "a pre-gate that did not merge onto main is RED" $? "$(why 4)"
[ "$(cls 5)" = RED ] && why 5 | grep -q 'train-red-heads'; check "a head a train named red is RED even with a green pre-gate" $? "$(why 5)"
[ "$(cls 6)" = UNKNOWN ] && why 6 | grep -q 'before verdicts were recorded'; check "a head only in daemon-done.tsv is UNKNOWN, never READY (that file keeps red heads too)" $? "$(cls 6) $(why 6)"
[ "$(cls 7)" = UNKNOWN ] && why 7 | grep -q 'started 1 time'; check "a pre-gate that never finished is UNKNOWN" $? "$(why 7)"
[ "$(cls 8)" = UNKNOWN ]; check "a green verdict for an OLDER head of the PR does not make the new head READY" $? "$(cls 8) $(why 8)"
[ "$(cls 9)" = UNKNOWN ] && why 9 | grep -q 'older than 72h'; check "a green verdict older than 72 h is UNKNOWN" $? "$(why 9)"
[ "$(cls 10)" = SKIP ]; check "a draft is SKIP" $? "$(cls 10)"
[ "$(cls 11)" = RED ] && why 11 | grep -q CONFLICTING; check "a PR GitHub calls CONFLICTING is RED" $? "$(why 11)"
[ "$(cls 12)" = RED ] && why 12 | grep -q 'lint'; check "a failed posted check is RED" $? "$(why 12)"
[ "$(cls 13)" = UNKNOWN ]; check "a green posted check alone is NOT READY by default (no check is the gate)" $? "$(cls 13)"
r="$(OPENWOP_TRAIN_READY_CHECKS=ci sel --tsv | awk -F'\t' '$1==13 {print $2}')"
[ "$r" = READY ]; check "...but is READY when OPENWOP_TRAIN_READY_CHECKS names it" $? "$r"
r="$(OPENWOP_TRAIN_READY_CHECKS=ci,e2e sel --tsv | awk -F'\t' '$1==13 {print $2}')"
[ "$r" = UNKNOWN ]; check "...and not when a named check never posted" $? "$r"

echo "▶ train-ready: candidates, JSON and honesty"
[ "$(sel --candidates)" = "2 1" ]; check "candidates are the READY PRs, smallest change first" $? "$(sel --candidates)"
[ "$(sel --candidates --max 1)" = "2" ]; check "--max caps the list" $? "$(sel --candidates --max 1)"
c="$(sel --candidates --include-unknown)"
# A shell pattern, not printf | grep -q: under pipefail an early grep exit can EPIPE the
# printf and read a true match as false (test-gate-tooling.sh bans that shape).
case " $c " in *" 3 "*|*" 4 "*|*" 5 "*|*" 10 "*|*" 11 "*|*" 12 "*) r=1 ;; " 2 1 "*) r=0 ;; *) r=1 ;; esac
check "--include-unknown appends UNKNOWN after READY, never RED or SKIP" $r "$c"
[ "$(sel 3 1 --candidates)" = "1" ] && [ "$(sel 3 1 --tsv | wc -l | tr -d ' ')" = 2 ]; check "explicit PR numbers limit the classification" $? "$(sel 3 1 --tsv)"
[ "$(sel 99 --tsv | cut -f2)" = SKIP ]; check "a PR that is not open is SKIP" $? "$(sel 99 --tsv)"
sel --json > "$T/json"
node -e '
  const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const ok = j.counts.READY === 2 && j.counts.RED === 5 && j.candidates.join() === "2,1"
    && j.coverage.notCovered.includes("e2e") && j.coverage.notCovered.some((s) => s.includes("tsc"))
    && j.prs.find((p) => p.pr === 3).evidence.failing[0] === "backend/typescript/test/x.test.ts";
  process.exit(ok ? 0 : 1);' "$T/json"
check "--json carries counts, candidates, the failing files and what READY does NOT cover" $? "$(head -c 600 "$T/json")"
sel | grep -q 'NOT covered: .*conformance.*e2e'; check "the human output says what READY does not cover" $? "$(sel | head -2)"
r="$(sel --heads 1=${A:0:12},3=$C,7=7777777 --tsv | cut -f1,2 | tr '\t\n' ': ')"
[ "$r" = "1:READY 3:RED 7:UNKNOWN " ]; check "--heads classifies exact (even short) heads offline" $? "$r"
rc=0; FAKE_GH_FAIL=1 sel --tsv >/dev/null 2>"$T/err" || rc=$?
[ "$rc" = 2 ] && grep -q 'gh pr list failed' "$T/err"; check "gh failing is exit 2 with the reason, never an empty READY list" $? "rc $rc $(cat "$T/err")"
rc=0; sel --heads 1=nope >/dev/null 2>&1 || rc=$?
[ "$rc" = 2 ]; check "a malformed --heads is exit 2" $? "rc $rc"

# ── the daemon writes the verdict ────────────────────────────────────────────
# The REAL run_lane and pregate_one, sourced; only checkout, installs, gh, git
# fetch/merge, the Tracegate CLI and vitest are doubles.
echo "▶ tracegate-daemon: a finished pre-gate records its verdict"
W="$T/work"; mkdir -p "$W/backend/typescript/node_modules/vitest" "$W/frontend/react/node_modules/vitest"
git -C "$W" init -q && git -C "$W" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
for d in backend/typescript frontend/react; do
  cat > "$W/$d/node_modules/vitest/vitest.mjs" <<'FAKE'
// fake vitest: red for the files named in FAKE_RED (comma list, repo-relative), and
// writes the JSON reporter's results.json where OPENWOP_TRACEGATE_RECORD points.
import fs from 'node:fs'; import path from 'node:path';
const files = process.argv.slice(2).filter((a) => !a.startsWith('-') && a !== 'run');
const red = (process.env.FAKE_RED || '').split(',').filter(Boolean);
const testResults = files.map((f) => ({ name: f, status: red.some((r) => f.endsWith(r)) ? 'failed' : 'passed' }));
fs.writeFileSync(path.join(process.env.OPENWOP_TRACEGATE_RECORD, 'results.json'), JSON.stringify({ testResults }));
process.exit(testResults.some((t) => t.status === 'failed') ? 1 : 0);
FAKE
done
daemon_pregate() { # daemon_pregate <FAKE_RED> <FAKE_CONFLICT>
  ( export OPENWOP_DAEMON_SOURCE_ONLY=1 OPENWOP_TRACEGATE_LEDGER="$T/dledger" OPENWOP_TRACEGATE_WORK="$W" OPENWOP_TRACEGATE_STDOUT_IS_LOG=1 \
      FAKE_RED="$1" FAKE_CONFLICT="$2" PATH="$T/dbin:$PATH"
    . "$ROOT/scripts/tracegate-daemon.sh"
    set +e
    checkout_work() { :; }; ensure_work_deps() { :; }; gate_live() { return 1; }; say() { echo "$*" >> "$T/dsay.txt"; }
    # select: one file per lane must run; ingest/report: nothing.
    TG() { if [ "$1" = select ]; then local run; run="$(printf '%s\n' "$@" | awk 'f{print;exit} $0=="--run"{f=1}')"
             local lane; lane="$(printf '%s\n' "$@" | awk 'f{print;exit} $0=="--lane"{f=1}')"
             local d; [ "$lane" = backend ] && d=backend/typescript || d=frontend/react
             : > "$run/selected.txt"; printf '{"decisions":{"%s/test/a.test.ts":{"run":true}}}' "$d" > "$run/predict.json"; fi; }
    git() { case "$*" in
              *" fetch "*) return 0 ;;
              *" merge -q"*) [ "$FAKE_CONFLICT" = 1 ] && return 1; return 0 ;;
              *" merge --abort"*|*" checkout "*) return 0 ;;
              *) command git "$@" ;;
            esac; }
    pregate_one ) >> "$T/dout" 2>&1 || true
}
mkdir -p "$T/dbin"
printf '#!/usr/bin/env bash\necho "42 %s"\n' "$A" > "$T/dbin/gh"; chmod +x "$T/dbin/gh"
DV="$T/dledger/pregate-verdicts.tsv"
daemon_pregate "" 0
[ "$(cut -f2,3,5,6,7 "$DV" 2>/dev/null)" = "$(printf '42\t%s\tgreen\tgreen\tgreen' "$A")" ]
check "a head green in both lanes is recorded green, with the main it merged onto" $? "$(cat "$DV" 2>/dev/null; tail -5 "$T/dout")"
[ "$(cut -f4 "$DV" 2>/dev/null | head -1)" = "$(git -C "$W" rev-parse --short=12 HEAD)" ]; check "...and the main column is that origin/main commit" $? "$(cut -f4 "$DV" 2>/dev/null)"
rm -rf "$T/dledger"
daemon_pregate "test/a.test.ts" 0
r="$(cut -f5,6,7,8 "$DV" 2>/dev/null)"
[ "$r" = "$(printf 'red\tRED\tRED\tbackend/typescript/test/a.test.ts,frontend/react/test/a.test.ts')" ]
check "a red lane is recorded red, per lane, naming each failing file repo-relative" $? "$r"
grep -q "	$A\$" "$T/dledger/daemon-done.tsv"; check "...and daemon-done.tsv still records it (unchanged behaviour)" $? ""
rm -rf "$T/dledger"
daemon_pregate "" 1
[ "$(cut -f5 "$DV" 2>/dev/null)" = conflict ]; check "a head that does not merge onto main is recorded as conflict" $? "$(cat "$DV" 2>/dev/null)"
rm -rf "$T/dledger"
# And the verdict reaches the selector: a daemon-green head is READY.
daemon_pregate "" 0
r="$(PATH="$T/bin:$PATH" OPENWOP_TRACEGATE_LEDGER="$T/dledger" OPENWOP_TRAIN_RED_LEDGER="$T/none.tsv" node "$ROOT/scripts/train-ready.mjs" --heads "42=$A" --tsv | cut -f2)"
[ "$r" = READY ]; check "the daemon's green verdict makes that head READY in train-ready.mjs" $? "$r"

echo
echo "== train-ready: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
