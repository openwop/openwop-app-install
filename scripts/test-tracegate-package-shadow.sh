#!/usr/bin/env bash
# ADR 1028 P1b — the gate's package step (`tracegate-package.sh shadow-compare`) can never
# fail the gate or hold it past its timeout. Fake package CLIs stand in for the package:
# one that selects, one that exits non-zero, one that hangs (with a child process). The
# last case is a sabotage witness: with the timeout removed, the hang is NOT bounded.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT/scripts/tracegate-package.sh"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-tg-pkg-test.XXXXXX")"
export TMPDIR="$T" # the sabotage case below is killed outright; what it leaves goes with $T
trap 'pkill -9 -f "$T/hang.cjs" 2>/dev/null; pkill -f "owp-tg-pkg-hang-$$" 2>/dev/null; rm -rf "$T"' EXIT
pass=0; fail=0
check() { if [ "$2" = 0 ]; then echo "  ✓ $1"; pass=$((pass+1)); else echo "  ✗ $1${3:+ — $3}"; fail=$((fail+1)); fi; }

fork="$T/fork"; mkdir -p "$fork"
printf '%s\n' "$ROOT/a.test.ts" "$ROOT/b.test.ts" "$ROOT/c.test.ts" > "$fork/selected.txt"
# As the package does in shadow: selected.txt is the whole lane; predict.json says what
# it would run (a, b and d; not c).
cat > "$T/good.mjs" <<EOF
const run = process.argv[process.argv.indexOf('--run') + 1];
require('fs').writeFileSync(run + '/selected.txt', ['$ROOT/a.test.ts', '$ROOT/b.test.ts', '$ROOT/c.test.ts', '$ROOT/d.test.ts'].join('\n') + '\n');
require('fs').writeFileSync(run + '/predict.json', JSON.stringify({ decisions: { 'a.test.ts': { run: true }, 'b.test.ts': { run: true }, 'c.test.ts': { run: false }, 'd.test.ts': { run: true } } }));
EOF
mv "$T/good.mjs" "$T/good.cjs"
printf 'process.exit(3);\n' > "$T/bad.cjs"
printf "require('child_process').spawn('sh', ['-c', 'exec -a owp-tg-pkg-hang-%s sleep 600'], { stdio: 'ignore' }); setInterval(() => {}, 1000);\n" "$$" > "$T/hang.cjs"

mkdir -m 700 "$T/shadow-tmp"
shadow() { # shadow <fake cli> [timeout] [keep] → exit code; row lands in $T/ledger
  TRACEGATE_PACKAGE_CLI="node $1" TRACEGATE_PACKAGE_LEDGER="$T/ledger" TRACEGATE_PACKAGE_TIMEOUT_S="${2:-30}" \
    TMPDIR="$T/shadow-tmp" OPENWOP_CI_KEEP_RUN_ARTIFACTS="${3:-0}" \
    bash "$SCRIPT" shadow-compare frontend "$fork" >"$T/out.txt" 2>&1
}
last() { tail -1 "$T/ledger/compare-frontend.tsv" | cut -f"$1"; }

echo "▶ tracegate-package shadow-compare (ADR 1028 P1b)"
# A log from before the `basis` column is set aside, not appended to.
mkdir -p "$T/ledger" && printf 'at\thead\tstatus\tsecs\tfork\tpackage\tonly_fork\tonly_package\tsuperset\nold\n' > "$T/ledger/compare-frontend.tsv"
shadow "$T/good.cjs"; rc=$?
check "a selection is compared and logged: exit 0" "$rc"
[ "$(last 3)" = ok ] && [ "$(last 5)" = 3 ] && [ "$(last 6)" = 3 ] && [ "$(last 7)" = 1 ] && [ "$(last 8)" = 1 ] && [ "$(last 9)" = no ]
check "...with fork 3, package 3, 1 only the fork runs, 1 only the package, not a superset" $? "$(tail -1 "$T/ledger/compare-frontend.tsv")"
[ "$(last 10)" = predict ]
check "...read from predict.json (what it would run), not its whole-lane selected.txt" $? "$(tail -1 "$T/ledger/compare-frontend.tsv")"
ls "$T"/ledger/compare-frontend.before-*.tsv >/dev/null 2>&1 && ! grep -q '^old$' "$T/ledger/compare-frontend.tsv" && head -1 "$T/ledger/compare-frontend.tsv" | grep -q 'basis$'
check "...and an older log (no basis column) is set aside, not mixed in" $?
[ -z "$(ls -A "$T/shadow-tmp")" ] && ! grep -q '^ci run artifact ' "$T/out.txt"
check "default shadow selection still removes its actual temporary run" $?

shadow "$T/good.cjs" 30 1; rc=$?
kept="$(sed -n 's/^ci run artifact (tracegate-package-frontend): //p' "$T/out.txt")"
[ "$rc" = 0 ] && [ "$(last 3)" = ok ] && [ -f "$kept/select.log" ] && [ -f "$kept/predict.json" ] \
  && grep -qF "$ROOT/d.test.ts" "$kept/selected.txt"
check "keep1 registers and retains the actual successful package selection and log" $?

shadow "$T/bad.cjs" 30 1; rc=$?
kept="$(sed -n 's/^ci run artifact (tracegate-package-frontend): //p' "$T/out.txt")"
[ "$rc" = 0 ] && [ "$(last 3)" = error-3 ] && [ -f "$kept/select.log" ] && [ ! -e "$kept/predict.json" ] \
  && grep -q 'ignored' "$T/out.txt"
check "keep1 preserves a failed partial package run without fabricating a prediction or changing ignored-error policy" $?

# The fork's side is its must-run files from predict.json, never its audit draw: here the
# fork selected a, b, c, but c is only an audit (run false, audit true).
# The keep1 runs above also compare and may leave diffs: count only what fork2 adds.
diffs_before="$(ls "$T"/ledger/compare-frontend-diff/ 2>/dev/null | wc -l | tr -d ' ')"
fork2="$T/fork2"; mkdir -p "$fork2"; cp "$fork/selected.txt" "$fork2/"
printf '{"decisions":{"%s/a.test.ts":{"run":true},"%s/b.test.ts":{"run":true},"%s/c.test.ts":{"run":false,"audit":true}}}' "$ROOT" "$ROOT" "$ROOT" > "$fork2/predict.json"
TRACEGATE_PACKAGE_CLI="node $T/good.cjs" TRACEGATE_PACKAGE_LEDGER="$T/ledger" bash "$SCRIPT" shadow-compare frontend "$fork2" >/dev/null 2>&1
[ "$(last 5)" = 2 ] && [ "$(last 7)" = 0 ] && [ "$(last 9)" = yes ] && [ "$(last 11)" = predict ]
check "the fork's side is its must-run files (predict.json), not its audit draw" $? "$(tail -1 "$T/ledger/compare-frontend.tsv")"
[ "$(tail -2 "$T/ledger/compare-frontend.tsv" | head -1 | cut -f11)" = selected ]
check "...and selected.txt only when the fork wrote no decisions (fork_basis = selected)" $? "$(tail -2 "$T/ledger/compare-frontend.tsv")"
d="$(ls -t "$T"/ledger/compare-frontend-diff/*.json 2>/dev/null | head -1)"
[ "$(ls "$T"/ledger/compare-frontend-diff/ | wc -l | tr -d ' ')" = "$((diffs_before + 1))" ] && node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j.onlyFork.length===0&&j.onlyPackage.join()==="d.test.ts"?0:1)' "$d"
check "...and each row that differs keeps which files, repo-relative (here only the package's d)" $? "$(cat "$d" 2>/dev/null)"

shadow "$T/bad.cjs"; rc=$?
check "a package that exits non-zero leaves the gate green (exit 0)" "$rc"
[ "$(last 3)" = error-3 ] && grep -q "ignored" "$T/out.txt"
check "...logged as error-3 and printed as ignored" $? "$(cat "$T/out.txt")"

t0=$(date +%s); shadow "$T/hang.cjs" 2; rc=$?; secs=$(( $(date +%s) - t0 ))
check "a package that hangs is killed: exit 0" "$rc"
[ "$secs" -le 10 ] && [ "$(last 3)" = timeout ]
check "...within its timeout (2 s here; took ${secs}s), logged as timeout" $?
sleep 0.5; ! pgrep -f "owp-tg-pkg-hang-$$" >/dev/null
check "...and the process it started is killed with it" $?

TRACEGATE_PACKAGE_LEDGER="$T/ledger" bash "$SCRIPT" shadow-compare frontend "$T/no-such-run" >/dev/null 2>&1
check "no fork selection: skipped, exit 0" $?

# A package that writes REPO-RELATIVE paths is compared on the same footing as the fork's
# absolute ones (both are normalised), so a format difference can't read as 0 overlap.
printf "require('fs').writeFileSync(process.argv[process.argv.indexOf('--run') + 1] + '/selected.txt', 'a.test.ts\\\\nb.test.ts\\\\nc.test.ts\\\\n');\n" > "$T/relative.cjs"
ndiff="$(ls "$T"/ledger/compare-frontend-diff/ | wc -l | tr -d " ")"
shadow "$T/relative.cjs"; rc=$?
[ "$rc" = 0 ] && [ "$(last 3)" = ok ] && [ "$(last 7)" = 0 ] && [ "$(last 8)" = 0 ] && [ "$(last 9)" = yes ]
check "a relative selection matches the fork's absolute one (0 only-fork, 0 only-package)" $? "$(tail -1 "$T/ledger/compare-frontend.tsv")"
[ "$(ls "$T"/ledger/compare-frontend-diff/ | wc -l | tr -d " ")" = "$ndiff" ]
check "...and a row with no difference keeps no diff file" $?

# Not installed: a checkout whose root node_modules predates P1a. The step must not reach
# for npx (a network fetch inside the gate); a fake npx on PATH fails the case if called.
repo="$T/repo"; mkdir -p "$repo/scripts" "$T/bin"
git -C "$repo" init -q && cp "$SCRIPT" "$ROOT/scripts/tracegate-package.config.json" "$repo/scripts/"
printf '#!/bin/sh\ntouch "%s/npx-called"\nexit 0\n' "$T" > "$T/bin/npx"; chmod +x "$T/bin/npx"
( cd "$repo" && PATH="$T/bin:$PATH" TMPDIR="$T/shadow-tmp" OPENWOP_CI_KEEP_RUN_ARTIFACTS=0 TRACEGATE_PACKAGE_LEDGER="$T/ledger3" bash scripts/tracegate-package.sh shadow-compare frontend "$fork" >"$T/out.txt" 2>&1 ); rc=$?
[ "$rc" = 0 ] && [ ! -e "$T/npx-called" ] && [ "$(tail -1 "$T/ledger3/compare-frontend.tsv" | cut -f3)" = not-installed ] && grep -q "not in this checkout's root node_modules" "$T/out.txt"
check "not installed: skipped as not-installed, exit 0, and npx never called" $? "$(cat "$T/out.txt")"

grep -qF '[ -n "$TG_RUN" ] && { bash "$ROOT/scripts/tracegate-package.sh" shadow-compare frontend "$TG_RUN" || true; }' "$ROOT/scripts/ci.sh"
check "the gate calls it guarded by || true, after the fork's frontend selection" $?

# record: under a daemon lease on the fork's broker. A fake broker logs its argv and the
# environment it was started with, then runs the command after `--` (or exits as told).
cat > "$T/broker.cjs" <<'JS'
const fs = require('fs'); const { spawnSync } = require('child_process');
const a = process.argv.slice(2); const i = a.indexOf('--');
fs.writeFileSync(process.env.FAKE_BROKER_LOG, JSON.stringify({ args: a.slice(0, i), config: process.env.TRACEGATE_CONFIG || '', ledger: process.env.TRACEGATE_LEDGER || '' }));
if (process.env.FAKE_BROKER_EXIT) process.exit(Number(process.env.FAKE_BROKER_EXIT));
process.exit(spawnSync(a[i + 1], a.slice(i + 2), { stdio: 'inherit' }).status);
JS
printf "require('fs').writeFileSync(process.env.FAKE_RUN_LOG, JSON.stringify({ args: process.argv.slice(2), config: process.env.TRACEGATE_CONFIG, ledger: process.env.TRACEGATE_LEDGER }));\n" > "$T/run.cjs"
record() { # record [broker exit] → exit code; logs in $T/broker.json and $T/run.json
  rm -f "$T/broker.json" "$T/run.json"
  FAKE_BROKER_LOG="$T/broker.json" FAKE_RUN_LOG="$T/run.json" FAKE_BROKER_EXIT="${1:-}" OPENWOP_TRACEGATE_LEDGER="$T/fork-ledger" \
    TRACEGATE_PACKAGE_CLI="node $T/run.cjs" TRACEGATE_PACKAGE_LEDGER="$T/ledger" TRACEGATE_PACKAGE_BROKER="$T/broker.cjs" \
    bash "$SCRIPT" record frontend >"$T/out.txt" 2>&1
}
record; rc=$?
node -e '
const fs = require("fs"); const b = JSON.parse(fs.readFileSync(process.argv[1], "utf8")), r = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const [root, T] = process.argv.slice(3);
process.exit(b.args.join(" ").includes("lease --quiet --class daemon --tokens 2") && b.config === "" && b.ledger === T + "/fork-ledger"
  && r.args.join(" ") === "run --lane frontend --mode shadow" && r.config === root + "/scripts/tracegate-package.config.json" && r.ledger === T + "/ledger" ? 0 : 1);' "$T/broker.json" "$T/run.json" "$ROOT" "$T" 2>/dev/null && [ "$rc" = 0 ]
check "record: a daemon lease on the fork's broker (fork env outside, package config and ledger inside)" $? "$(cat "$T/broker.json" "$T/run.json" "$T/out.txt" 2>/dev/null)"
record 75; rc=$?
[ "$rc" = 75 ] && [ ! -e "$T/run.json" ] && grep -q "asked this recording to yield" "$T/out.txt"
check "record: a lease the broker stops exits 75 and says so" $? "rc=$rc $(cat "$T/out.txt")"
record 2; rc=$?
[ "$rc" = 2 ] && [ ! -e "$T/run.json" ] && grep -q "never runs outside a lease" "$T/out.txt"
check "record: no lease, no recording (exit 2, nothing run)" $? "rc=$rc $(cat "$T/out.txt")"

# The daemon's package recording (ADR 1028 P1): the package reuses no footprint older than
# 72 h and nothing else records for it, so the nightly window re-records it. The daemon's
# functions are sourced with checkout_work and the gate check stubbed, against a fake
# work tree whose tracegate-package.sh logs how it was called and exits $FAKE_RECORD_EXIT.
daemon_record() { # daemon_record <DAEMON_YIELD> [record exit] → prints the due lanes, then logs
  ( work="$T/work"; mkdir -p "$work/scripts"
    printf '#!/usr/bin/env bash\necho "$* lease=${TRACEGATE_PACKAGE_NO_LEASE:-} ledger=$TRACEGATE_PACKAGE_LEDGER" >> "%s/calls.txt"\nexit "${FAKE_RECORD_EXIT:-0}"\n' "$T" > "$work/scripts/tracegate-package.sh"
    [ -d "$work/.git" ] || { git -C "$work" init -q && git -C "$work" -c user.name=t -c user.email=t@localhost commit -q --allow-empty -m t; }
    export OPENWOP_DAEMON_SOURCE_ONLY=1 OPENWOP_TRACEGATE_LEDGER="$T/dledger" OPENWOP_TRACEGATE_WORK="$work" \
      TRACEGATE_PACKAGE_LEDGER="$T/pledger" OPENWOP_TRACEGATE_STDOUT_IS_LOG=1 FAKE_RECORD_EXIT="${2:-0}"
    . "$ROOT/scripts/tracegate-daemon.sh"
    checkout_work() { :; }; gate_live() { return 1; }; say() { echo "$*" >> "$T/say.txt"; }
    DAEMON_YIELD="$1"
    package_record_due && echo "due:$PKG_DUE" && package_record ) 2>&1
}
rm -rf "$T/pledger" "$T/calls.txt" "$T/say.txt"
out="$(daemon_record broker)"
[ "$out" = "due: frontend" ] && grep -q '^record frontend lease=1 ledger='"$T"'/pledger$' "$T/calls.txt" && [ -s "$T/pledger/record-frontend.last" ] \
  && [ "$(cut -f3,4 "$T/pledger/record.tsv")" = "$(printf 'frontend\t0')" ]
check "daemon: a lane never recorded is due, recorded inside the tick's lease, stamped and logged" $? "$out $(cat "$T/calls.txt" "$T/say.txt" 2>/dev/null)"
out="$(daemon_record broker)"
[ -z "$out" ] && [ "$(wc -l < "$T/calls.txt" | tr -d ' ')" = 1 ]
check "daemon: a lane recorded within 20 h is not due again" $? "$out"
echo $(( $(date +%s) - 72001 )) > "$T/pledger/record-frontend.last"
out="$(daemon_record legacy)"
[ "$out" = "due: frontend" ] && [ "$(wc -l < "$T/calls.txt" | tr -d ' ')" = 1 ] && grep -q "needs this tick's broker lease" "$T/say.txt"
check "daemon: a tick without a broker lease records nothing" $? "$out $(cat "$T/say.txt")"
out="$(daemon_record broker 75)"; before="$(cat "$T/pledger/record-frontend.last")"
[ "$(( $(date +%s) - before ))" -ge 72000 ] && [ "$(tail -1 "$T/pledger/record.tsv" | cut -f4)" = 75 ]
check "daemon: a stopped recording is logged and NOT stamped, so it is due next tick" $? "$(tail -1 "$T/pledger/record.tsv")"
out="$(daemon_record broker 75)"; n0="$(wc -l < "$T/calls.txt" | tr -d ' ')"
[ "$out" = "due: frontend" ]
check "daemon: a run the broker stopped (75) is not a failure, so it stays due" $? "$out"
daemon_record broker 1 >/dev/null; daemon_record broker 1 >/dev/null; n1="$(wc -l < "$T/calls.txt" | tr -d ' ')"
out="$(daemon_record broker 1)"; n2="$(wc -l < "$T/calls.txt" | tr -d ' ')"
[ $((n1 - n0)) = 2 ] && [ -z "$out" ] && [ "$n2" = "$n1" ] && grep -q "failed 2 time(s) in 20 h" "$T/say.txt"
check "daemon: after 2 failures in 20 h a lane is not tried again (no whole lane every 20 min)" $? "n0=$n0 n1=$n1 n2=$n2 out=$out"
grep -q 'elif .*-le 5 \] && package_record_due; then' "$ROOT/scripts/tracegate-daemon.sh"
check "daemon: the recording is in the nightly window, after the nightly" $?

# Sabotage witness: the same hang with the alarm removed is NOT bounded. The watchdog
# here stops it at 6 s; reaching the watchdog is the expected (red) outcome.
sed 's/alarm \$s; //' "$SCRIPT" > "$T/sabotaged.sh"
grep -q 'alarm \$s' "$T/sabotaged.sh" && check "sabotage applied" 1 "alarm still present"
t0=$(date +%s)
( TRACEGATE_PACKAGE_CLI="node $T/hang.cjs" TRACEGATE_PACKAGE_LEDGER="$T/ledger2" TRACEGATE_PACKAGE_TIMEOUT_S=2 \
    bash "$T/sabotaged.sh" shadow-compare frontend "$fork" >/dev/null 2>&1 ) & sp=$!
( sleep 6; kill -9 "$sp" 2>/dev/null; pkill -9 -f "$T/hang.cjs" 2>/dev/null; pkill -f "owp-tg-pkg-hang-$$" 2>/dev/null ) & wd=$!
wait "$sp" 2>/dev/null; secs=$(( $(date +%s) - t0 )); kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
[ "$secs" -ge 6 ]
check "sabotage witness: without the timeout the hang runs on (stopped by the watchdog at ${secs}s)" $?

# ADR 1028 P1b/P3 prep — every lane in the package config loads the package's recorder,
# and only under TRACEGATE_RECORD without OPENWOP_TRACEGATE_RECORD (two recorders would
# share one V8 session). Without it `tracegate-package.sh record <lane>` records nothing
# and doctor --canary fails the lane (the backend lacked it until 2026-12-02).
for lane_dir in $(node -e 'const c=require(process.argv[1]);for(const l of Object.values(c.lanes))console.log(l.dir)' "$ROOT/scripts/tracegate-package.config.json"); do
  cfg="$ROOT/$lane_dir/vitest.config.ts"
  grep -qF "...(process.env.TRACEGATE_RECORD && !process.env.OPENWOP_TRACEGATE_RECORD ? ['tracegate-ci/vitest-setup'] : [])," "$cfg"
  check "$lane_dir loads the package recorder, only without the fork's" $? "$cfg"
done

# unique-kill: scripts/tracegate-package.sh — an interrupted shadow-compare leaving its run dir behind.
for keep in 0 1; do
  mkdir -p "$T/int$keep"
  TMPDIR="$T/int$keep" OPENWOP_CI_KEEP_RUN_ARTIFACTS=$keep TRACEGATE_PACKAGE_CLI="node $T/hang.cjs" TRACEGATE_PACKAGE_LEDGER="$T/ledger3" \
    TRACEGATE_PACKAGE_TIMEOUT_S=20 bash "$SCRIPT" shadow-compare frontend "$fork2" >/dev/null 2>&1 &
  ip=$!
  for _ in $(seq 1 50); do ls "$T/int$keep"/owp-tracegate-pkg-frontend.*/select.log >/dev/null 2>&1 && break; sleep 0.1; done
  made=$(ls -d "$T/int$keep"/owp-tracegate-pkg-frontend.* 2>/dev/null | wc -l | tr -d ' ')
  for c in $(pgrep -P "$ip"); do kill "$c" 2>/dev/null; done; kill "$ip" 2>/dev/null; wait "$ip" 2>/dev/null
  left=$(ls -d "$T/int$keep"/owp-tracegate-pkg-frontend.* 2>/dev/null | wc -l | tr -d ' ')
  [ "$made" = 1 ] && [ "$left" = "$keep" ]
  check "an interrupted shadow-compare leaves $keep run dir(s) with keep=$keep" $? "made $made, left $left"
done

if [ "$fail" = 0 ]; then echo "== tracegate package shadow: $pass passed =="; else echo "== tracegate package shadow: $fail FAILED, $pass passed =="; fi
[ "$fail" = 0 ]
