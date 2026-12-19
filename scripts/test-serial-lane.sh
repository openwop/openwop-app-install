#!/usr/bin/env bash
# Behaviour test for the gate's serial load-sensitive lane (scripts/ci.sh, the
# block between `# >>> serial load-sensitive lane` and `# <<< …`, and the backend
# call site from `be_rc=0` to the line that exits on a red lane).
#
# It runs ci.sh's OWN code (extracted, not copied) against a fake repo and a fake
# `npm`/`tg_vitest`, and pins:
#   1. whole lane (shadow/off): the parallel run gets the exclude list and no
#      file args; the serial run gets every listed file, --maxWorkers=1
#      --no-file-parallelism, and NO exclude list; results merge into results.json;
#   2. a red serial lane fails the gate (the real call site exits non-zero), and
#      so does a red parallel lane with a green serial one;
#   3. enforce: the Tracegate selection is split — listed files go only to the
#      serial run, the rest only to the parallel one; an all-serial selection
#      skips the parallel run, a selection with no listed file skips the serial;
#   4. a stale list entry fails the lane before anything runs;
#   6. ADR 1231 — the machine-written quarantine (scripts/lib/quarantine.mjs,
#      the real file, against a seeded ledger): its serial tier joins the serial
#      lane, its non-blocking tier runs in its own lane whose red does NOT fail
#      the gate, a critical-area file is never non-blocking, a vanished file
#      drops out, enforce routes each selected file to its lane, and
#      OPENWOP_QUARANTINE=off restores the hand list alone (run before 5);
#   5. the REAL vitest config excludes exactly the listed files when
#      OPENWOP_VITEST_EXCLUDE_LIST is set, and nothing when it is not (needs
#      backend/typescript/node_modules; says SKIPPED otherwise, never passes
#      silently).
# Offline, no real test suite runs.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CI="$ROOT/scripts/ci.sh"
LIST="$ROOT/scripts/lib/load-sensitive-tests.txt"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-serial-lane.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fails=0
ok() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1" >&2; fails=$((fails + 1)); }

BLOCK="$(sed -n '/^# >>> serial load-sensitive lane/,/^# <<< serial load-sensitive lane/p' "$CI")"
CALL="$(sed -n '/^be_rc=0$/,/^\[ "\$be_rc" -eq 0 \] ||/p' "$CI")"
[ -n "$BLOCK" ] && grep -q '^be_vitest_lanes()' <<<"$BLOCK" || { echo "test-serial-lane: the serial-lane block is gone from ci.sh" >&2; exit 1; }
grep -q '^be_vitest_lanes ' <<<"$CALL" || { echo "test-serial-lane: the backend call site no longer runs be_vitest_lanes" >&2; exit 1; }

# The list itself: every entry exists in the real tree (the gate checks this too).
ENTRIES=()
while IFS= read -r e; do ENTRIES+=("$e"); done < <(sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' "$LIST" | grep -v '^$')
[ "${#ENTRIES[@]}" -gt 0 ] && ok "the list names ${#ENTRIES[@]} file(s)" || bad "the list is empty"
for e in "${ENTRIES[@]}"; do [ -f "$ROOT/backend/typescript/$e" ] || bad "list entry $e does not exist"; done

# Fake repo: the real list, a stub file per entry, and one ordinary test file.
FR="$T/repo"; mkdir -p "$FR/scripts/lib" "$FR/backend/typescript/test" "$T/bin"
cp "$LIST" "$FR/scripts/lib/load-sensitive-tests.txt"
for e in "${ENTRIES[@]}" test/ordinary.test.ts; do mkdir -p "$(dirname "$FR/backend/typescript/$e")"; : > "$FR/backend/typescript/$e"; done

# Fake npm: records its argv and the two env vars that matter, writes a vitest
# JSON report where the recorder would, exits $FAKE_SER_RC.
cat > "$T/bin/npm" <<'SH'
#!/usr/bin/env bash
{ echo "ARGS $*"; echo "EXCLUDE ${OPENWOP_VITEST_EXCLUDE_LIST-<unset>}"; echo "RESULTS ${OPENWOP_TRACEGATE_RESULTS_NAME-<unset>}"; echo "AUDIT ${OPENWOP_PAYLOAD_AUDIT-<unset>}"; } >> "$FAKE_LOG.serial"
if [ -n "${OPENWOP_TRACEGATE_RECORD:-}" ]; then
  st=passed; [ "${FAKE_SER_RC:-0}" = 0 ] || st=failed
  nm=/x/serial.test.ts
  case "$*" in *q-nb.test.ts*) st=passed; [ "${FAKE_NB_RC:-0}" = 0 ] || st=failed; for a in "$@"; do case "$a" in *q-nb.test.ts) nm="$a" ;; esac; done ;; esac
  extra=""
  # FAKE_NB_ALL_RESULTS=1: every other non-blocking file reports PASSED (vitest's
  # shape when a file throws an unhandled error outside its tests: exit 1, all passed).
  if [ -n "${FAKE_NB_ALL_RESULTS:-}" ]; then for a in "$@"; do case "$a" in *q-nb.test.ts) ;; *q-nb*.test.ts) extra="$extra,{\"name\":\"$a\",\"status\":\"passed\"}" ;; esac; done; fi
  printf '{"success":%s,"numTotalTestSuites":1,"testResults":[{"name":"%s","status":"%s"}%s]}\n' "$([ "$st" = passed ] && echo true || echo false)" "$nm" "$st" "$extra" > "$OPENWOP_TRACEGATE_RECORD/$OPENWOP_TRACEGATE_RESULTS_NAME"
fi
case "$*" in *q-nb.test.ts*) exit "${FAKE_NB_RC:-0}" ;; esac
exit "${FAKE_SER_RC:-0}"
SH
chmod +x "$T/bin/npm"

# One scenario = one fresh bash running the extracted block + call site.
run() { # run <name> <mode> <par rc> <ser rc> [selected file (relative to backend/typescript)…]
  local name="$1" mode="$2" prc="$3" src="$4"; shift 4
  local sel="" f
  for f in "$@"; do sel+="\"$FR/backend/typescript/$f\" "; done
  LOG="$T/$name"; : > "$LOG.par"; : > "$LOG.serial"; mkdir -p "$T/run-$name"
  printf '{"success":true,"numTotalTestSuites":1,"testResults":[{"name":"/x/par.test.ts","status":"passed"}]}\n' > "$T/run-$name/results.json"
  cat > "$T/$name.sh" <<SH
set -euo pipefail
ROOT="$FR"
step() { echo "STEP \$*"; }
TG_MODE=$mode; TG_RUN="$T/run-$name"; TG_LANE=backend; TG_ARGS=($sel)
tg_vitest() { { echo "ARGS \$*"; echo "TG_ARGS \${TG_ARGS[*]-}"; } >> "$LOG.par"; for a in "\$@"; do case "\$a" in OPENWOP_VITEST_EXCLUDE_LIST=*) cp "\${a#*=}" "$LOG.excl" ;; esac; done; return $prc; }
tg_end() { echo "TG_END \$1"; }
tg_recheck_reds() { :; }
tg_red_packet() { :; }
OPENWOP_PAYLOAD_AUDIT_DIR=/audit
PROOFLINE_AB_DIR="${AB_DIR:-}"
$BLOCK
$CALL
echo "GATE CONTINUES"
SH
  set +e
  PATH="$T/bin:$PATH" FAKE_LOG="$LOG" FAKE_SER_RC="$src" FAKE_NB_RC="${NB_RC:-0}" bash "$T/$name.sh" > "$LOG.out" 2>&1
  RC=$?
  set -e
}

# 1. whole lane, both green
run shadow shadow 0 0
[ "$RC" = 0 ] && grep -q '^GATE CONTINUES' "$T/shadow.out" && ok "shadow, both green: the gate continues" || bad "shadow green: rc=$RC $(cat "$T/shadow.out")"
grep -q "OPENWOP_VITEST_EXCLUDE_LIST=$FR/scripts/lib/load-sensitive-tests.txt" "$T/shadow.par" && ok "the parallel run gets the exclude list" || bad "parallel run lacks the exclude list: $(cat "$T/shadow.par")"
grep -qx 'TG_ARGS ' "$T/shadow.par" && ok "the parallel run takes no file args (whole lane)" || bad "parallel TG_ARGS not empty: $(cat "$T/shadow.par")"
grep -q -- '--maxWorkers=1 --no-file-parallelism' "$T/shadow.serial" && ok "the serial run is one worker, no file parallelism" || bad "serial flags: $(cat "$T/shadow.serial")"
for e in "${ENTRIES[@]}"; do grep -q "$FR/backend/typescript/$e" "$T/shadow.serial" || bad "serial run is missing $e"; done
ok "the serial run names every listed file"
grep -qx 'EXCLUDE <unset>' "$T/shadow.serial" && ok "the serial run does NOT carry the exclude list" || bad "serial run carries the exclude list"
grep -qx 'RESULTS results-serial.json' "$T/shadow.serial" && ok "the serial results go to results-serial.json" || bad "serial results name: $(cat "$T/shadow.serial")"
grep -qx 'AUDIT /audit' "$T/shadow.serial" && ok "the serial run keeps the lane's env (payload audit)" || bad "serial run lost the lane env"
n="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).testResults.length)' "$T/run-shadow/results.json")"
[ "$n" = 2 ] && [ ! -e "$T/run-shadow/results-serial.json" ] && ok "serial results merged into results.json (Tracegate sees both runs)" || bad "merge: $n results"
grep -q 'serial.test.ts' "$T/run-shadow/results.json" || bad "merged results lack the serial file"

# 2. a red serial lane fails the gate; a red parallel lane does too
run serred shadow 0 1
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/serred.out" && grep -q 'backend vitest FAILED' "$T/serred.out" && ok "a red SERIAL lane fails the gate (rc=$RC)" || bad "serial red did not fail the gate: rc=$RC $(cat "$T/serred.out")"
grep -q '^TG_END 1' "$T/serred.out" && ok "tg_end sees the serial lane's red" || bad "tg_end rc: $(grep TG_END "$T/serred.out")"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(j.success===false && j.testResults.some(t=>t.status==="failed") ? 0 : 1)' "$T/run-serred/results.json" \
  && ok "the merged report keeps the serial failure (red packet + recheck see it)" || bad "merged report lost the serial failure"
run parred shadow 1 0
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/parred.out" && ok "a red PARALLEL lane still fails the gate" || bad "parallel red: rc=$RC"
grep -q -- '--maxWorkers=1' "$T/parred.serial" && ok "the serial lane still runs after a red parallel lane (one red packet for both)" || bad "serial skipped after parallel red"

# 2b. ADR 1237 P2 — a FULL lane leaves the warm A/B the parallel run's OWN
# exclude list (a copy taken before it is deleted), so the warm pass excludes
# the identical set by construction, quarantine entries included.
mkdir -p "$T/ab"; AB_DIR="$T/ab" run abcopy shadow 0 0
[ -s "$T/ab/exclude.txt" ] && cmp -s "$T/ab/exclude.txt" "$T/abcopy.excl" && ok "full lane: the A/B gets the parallel run's exact exclude list" || bad "A/B exclude copy: $(cat "$T/ab/exclude.txt" 2>&1) vs $(cat "$T/abcopy.excl" 2>&1)"
run noab shadow 0 0
[ ! -e "$T/ab-noab" ] && ok "no A/B dir: nothing is copied (partial lanes, OPENWOP_PROOFLINE_AB unset dir)" || bad "copy without an A/B dir"

# 3. enforce: the selection is split
run enf enforce 0 0 test/ordinary.test.ts "${ENTRIES[0]}"
grep -q "TG_ARGS $FR/backend/typescript/test/ordinary.test.ts\$" "$T/enf.par" && ok "enforce: the parallel run gets only the unlisted selection" || bad "enforce parallel: $(cat "$T/enf.par")"
grep -q "$FR/backend/typescript/${ENTRIES[0]}" "$T/enf.serial" && ! grep -q ordinary "$T/enf.serial" && ok "enforce: the serial run gets only the selected listed file" || bad "enforce serial: $(cat "$T/enf.serial")"
[ "${#ENTRIES[@]}" -lt 2 ] || ! grep -q "${ENTRIES[1]}" "$T/enf.serial" || bad "enforce ran an unselected listed file"
run enfser enforce 0 0 "${ENTRIES[0]}"
[ ! -s "$T/enfser.par" ] && grep -q -- '--maxWorkers=1' "$T/enfser.serial" && [ "$RC" = 0 ] && ok "enforce, only listed files selected: no parallel run, serial runs" || bad "enforce all-serial: par=$(cat "$T/enfser.par") rc=$RC"
run enfpar enforce 0 1 test/ordinary.test.ts
[ ! -s "$T/enfpar.serial" ] && [ -s "$T/enfpar.par" ] && [ "$RC" = 0 ] && ok "enforce, no listed file selected: the serial run is skipped" || bad "enforce no-serial: serial=$(cat "$T/enfpar.serial") rc=$RC"

# 4. a stale entry fails before anything runs
printf 'test/renamed-away.test.ts\n' >> "$FR/scripts/lib/load-sensitive-tests.txt"
run stale shadow 0 0
[ "$RC" != 0 ] && [ ! -s "$T/stale.par" ] && [ ! -s "$T/stale.serial" ] && grep -q 'stale entry' "$T/stale.out" && ok "a stale list entry fails the lane before anything runs" || bad "stale entry: rc=$RC $(cat "$T/stale.out")"
cp "$LIST" "$FR/scripts/lib/load-sensitive-tests.txt"

# 6. ADR 1231 — the machine-written quarantine, through the REAL quarantine.mjs.
cp "$ROOT/scripts/lib/quarantine.mjs" "$ROOT/scripts/lib/entry-module.mjs" "$ROOT/scripts/lib/risk-rules.mjs" "$FR/scripts/lib/"
for e in test/q-serial.test.ts test/q-nb.test.ts test/q-tenant-nb.test.ts; do : > "$FR/backend/typescript/$e"; done
QL="$T/qledger"; mkdir -p "$QL/quarantine"
cat > "$QL/quarantine/state.json" <<'JSON'
{"version":1,"files":{"backend":{
 "backend/typescript/test/q-serial.test.ts":{"tier":"serial","since":"2026-12-01T00:00:00Z","reason":"t","clean":0},
 "backend/typescript/test/q-nb.test.ts":{"tier":"nonblocking","since":"2026-12-01T00:00:00Z","reason":"t","clean":0},
 "backend/typescript/test/q-tenant-nb.test.ts":{"tier":"nonblocking","since":"2026-12-01T00:00:00Z","reason":"t","clean":0},
 "backend/typescript/test/q-renamed-away.test.ts":{"tier":"serial","since":"2026-12-01T00:00:00Z","reason":"t","clean":0}}}}
JSON
cp "$QL/quarantine/state.json" "$T/seed-state.json"
# A Tracegate footprint showing q-nb loads nothing critical (no footprint = critical).
node -e '
  const fs=require("fs"),path=require("path"),crypto=require("crypto"),zlib=require("zlib");const L=process.argv[1];
  const h="b0b0"; fs.mkdirSync(path.join(L,"blobs"),{recursive:true});
  fs.writeFileSync(path.join(L,"blobs",h+".json.gz"),zlib.gzipSync(JSON.stringify(["backend/typescript/src/plain.ts"])));
  const f="backend/typescript/test/q-nb.test.ts"; const d=path.join(L,"fp","backend",crypto.createHash("sha256").update(f).digest("hex").slice(0,32));
  fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(path.join(d,"c.json.gz"),zlib.gzipSync(JSON.stringify({testFile:f,recordedAt:new Date().toISOString(),loaded:h})));' "$QL"
reseed() { cp "$T/seed-state.json" "$QL/quarantine/state.json"; rm -f "$QL"/quarantine/outcomes-* "$QL"/quarantine/log-*; }
export OPENWOP_TRACEGATE_LEDGER="$QL"
nb_args() { grep '^ARGS ' "$1" | grep 'q-nb.test.ts' || true; } # the non-blocking run's argv line
run qgreen shadow 0 0
[ "$RC" = 0 ] && grep -q '^GATE CONTINUES' "$T/qgreen.out" && ok "quarantine, all green: the gate continues" || bad "quarantine green: rc=$RC $(cat "$T/qgreen.out")"
xf="$(sed -n 's/.*OPENWOP_VITEST_EXCLUDE_LIST=\([^ ]*\).*/\1/p' "$T/qgreen.par" | head -1)"
[ -n "$xf" ] && [ "$xf" != "$FR/scripts/lib/load-sensitive-tests.txt" ] && ok "quarantine: the parallel run gets a merged exclude list" || bad "quarantine exclude: $(cat "$T/qgreen.par")"
want="$( { printf '%s\n' "${ENTRIES[@]}"; printf '%s\n' test/q-serial.test.ts test/q-tenant-nb.test.ts test/q-nb.test.ts; } | sort)"
[ "$(sort "$T/qgreen.excl" 2>/dev/null)" = "$want" ] && ok "quarantine: the exclude list is the hand list + every existing quarantined file" || bad "exclude list: $(cat "$T/qgreen.excl" 2>/dev/null)"
[ ! -e "$xf" ] && ok "quarantine: the merged exclude list is removed after the lane" || bad "exclude temp file leaked: $xf"
grep '^ARGS ' "$T/qgreen.serial" | grep -v 'q-nb.test.ts' | grep -q 'q-serial.test.ts' && ok "quarantine: the serial tier joins the serial lane" || bad "serial tier missing: $(cat "$T/qgreen.serial")"
grep '^ARGS ' "$T/qgreen.serial" | grep -v 'q-nb.test.ts' | grep -q 'q-tenant-nb.test.ts' && ok "quarantine: a CRITICAL file the state calls non-blocking runs in the BLOCKING serial lane" || bad "critical file not serial: $(cat "$T/qgreen.serial")"
[ -n "$(nb_args "$T/qgreen.serial")" ] && ! nb_args "$T/qgreen.serial" | grep -q 'q-tenant-nb\|q-serial' && ok "quarantine: the non-blocking tier runs alone in its own lane, with no critical file" || bad "nb lane argv: $(nb_args "$T/qgreen.serial")"
grep -qx 'RESULTS results-nonblocking.json' "$T/qgreen.serial" && ok "quarantine: the non-blocking results go to results-nonblocking.json" || bad "nb results name: $(cat "$T/qgreen.serial")"
grep -q 'q-renamed-away' "$T/qgreen.serial" && bad "a vanished quarantined file was passed to vitest" || ok "quarantine: a quarantined file that no longer exists drops out (no stale-entry red)"
n="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).testResults.length)' "$T/run-qgreen/results.json")"
[ "$n" = 3 ] && ok "quarantine: parallel + serial + non-blocking results merged for Tracegate" || bad "quarantine merge: $n results"
run qserred shadow 0 1
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/qserred.out" && ok "quarantine: a red in the serial lane still fails the gate" || bad "quarantine serial red: rc=$RC"
run qenf enforce 0 0 test/ordinary.test.ts test/q-nb.test.ts test/q-serial.test.ts
grep -q "TG_ARGS $FR/backend/typescript/test/ordinary.test.ts\$" "$T/qenf.par" \
  && grep '^ARGS ' "$T/qenf.serial" | grep -v 'q-nb.test.ts' | grep -q 'q-serial' && [ -n "$(nb_args "$T/qenf.serial")" ] && ! nb_args "$T/qenf.serial" | grep -q q-serial \
  && ok "quarantine, enforce: each selected file goes to its own lane" || bad "quarantine enforce: par=$(cat "$T/qenf.par") ser=$(cat "$T/qenf.serial")"
# A non-blocking red is re-run ALONE (OPENWOP_QUARANTINE_RECHECK_CMD fakes the solo run).
reseed
OPENWOP_QUARANTINE_SELFTEST=1 OPENWOP_QUARANTINE_RECHECK_CMD='exit 0' NB_RC=1 run qnbred shadow 0 0
[ "$RC" = 0 ] && grep -q '^GATE CONTINUES' "$T/qnbred.out" && grep -q 'PASSED alone: a flake' "$T/qnbred.out" && ok "quarantine: a non-blocking red that PASSES alone is a flake: reported, the gate continues" || bad "nb flake: rc=$RC $(cat "$T/qnbred.out")"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(j.testResults.some(t=>t.status==="failed") ? 0 : 1)' "$T/run-qnbred/results.json" \
  && ok "quarantine: the non-blocking red still reaches Tracegate's results" || bad "nb red lost from results"
grep -q $'\tq-nb.test.ts\|test/q-nb.test.ts\t[^\t]*\tflaky\tnonblocking' "$QL"/quarantine/outcomes-* && ok "quarantine: the solo pass is recorded flaky (nonblocking)" || bad "nb flake not recorded: $(cat "$QL"/quarantine/outcomes-* 2>/dev/null)"
reseed
OPENWOP_QUARANTINE_SELFTEST=1 OPENWOP_QUARANTINE_RECHECK_CMD='exit 1' NB_RC=1 run qnbreal shadow 0 0
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/qnbreal.out" && grep -q 'FAILS alone' "$T/qnbreal.out" && ok "quarantine: a DETERMINISTIC non-blocking failure (fails alone) FAILS the gate" || bad "nb real let the gate pass: rc=$RC $(cat "$T/qnbreal.out")"
grep -q 'test/q-nb.test.ts\t[^\t]*\treal\tnonblocking' "$QL"/quarantine/outcomes-* 2>/dev/null || grep -q $'test/q-nb.test.ts\t[^\t]*\treal\tnonblocking' "$QL"/quarantine/outcomes-* && ok "quarantine: ...and it is recorded real" || bad "nb real not recorded: $(cat "$QL"/quarantine/outcomes-* 2>/dev/null)"
reseed
# The fake solo runner is refused outside a self-test: the red stands.
OPENWOP_QUARANTINE_RECHECK_CMD='exit 0' NB_RC=1 run qnbnomark shadow 0 0
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/qnbnomark.out" && grep -q 'outside a self-test' "$T/qnbnomark.out" && ok "quarantine: OPENWOP_QUARANTINE_RECHECK_CMD without the self-test marker is refused (the red stands)" || bad "recheck cmd honoured outside a self-test: rc=$RC $(cat "$T/qnbnomark.out")"
# Two non-blocking files: one FLAKES (passes alone), the other reports NO result. Must stay red.
reseed
: > "$FR/backend/typescript/test/q-nb2.test.ts"
node -e '
  const fs=require("fs"),path=require("path"),crypto=require("crypto"),zlib=require("zlib");const [L,seed]=process.argv.slice(1);
  const st=JSON.parse(fs.readFileSync(seed,"utf8")); const f="backend/typescript/test/q-nb2.test.ts";
  st.files.backend[f]={tier:"nonblocking",since:"2026-12-01T00:00:00Z",reason:"t",clean:0};
  fs.writeFileSync(path.join(L,"quarantine","state.json"),JSON.stringify(st));
  const d=path.join(L,"fp","backend",crypto.createHash("sha256").update(f).digest("hex").slice(0,32));
  fs.mkdirSync(d,{recursive:true}); fs.writeFileSync(path.join(d,"c.json.gz"),zlib.gzipSync(JSON.stringify({testFile:f,recordedAt:new Date().toISOString(),loaded:"b0b0"})));' "$QL" "$T/seed-state.json"
OPENWOP_QUARANTINE_SELFTEST=1 OPENWOP_QUARANTINE_RECHECK_CMD='exit 0' NB_RC=1 run qnbmissing shadow 0 0
[ -n "$(nb_args "$T/qnbmissing.serial" | grep q-nb2)" ] || bad "setup: q-nb2 did not run non-blocking: $(cat "$T/qnbmissing.serial")"
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/qnbmissing.out" && grep -q 'reported NO result' "$T/qnbmissing.out" && ok "quarantine: a flake in one non-blocking file + NO result for another does NOT go green" || bad "missing result forgiven: rc=$RC $(cat "$T/qnbmissing.out")"
# Round 3: q-nb FLAKES (failed in the lane, passes alone); q-nb2 is marked PASSED but
# throws an unhandled error (vitest exits 1, every file still passed) and fails
# alone. Re-running only the failed files would forgive this. Must stay red.
reseed
node -e 'const fs=require("fs");const st=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));st.files.backend["backend/typescript/test/q-nb2.test.ts"]={tier:"nonblocking",since:"2026-12-01T00:00:00Z",reason:"t",clean:0};fs.writeFileSync(process.argv[1],JSON.stringify(st))' "$QL/quarantine/state.json"
OPENWOP_QUARANTINE_SELFTEST=1 OPENWOP_QUARANTINE_RECHECK_CMD='case "$1" in *q-nb2*) exit 1 ;; *) exit 0 ;; esac' FAKE_NB_ALL_RESULTS=1 NB_RC=1 run qnbunhandled shadow 0 0
[ -n "$(nb_args "$T/qnbunhandled.serial" | grep q-nb2)" ] || bad "setup: q-nb2 did not run non-blocking: $(cat "$T/qnbunhandled.serial")"
[ "$RC" != 0 ] && ! grep -q '^GATE CONTINUES' "$T/qnbunhandled.out" && grep -q 'q-nb2.test.ts FAILS alone' "$T/qnbunhandled.out" \
  && ok "quarantine: an unhandled error in one non-blocking file (marked passed) + a flake in another stays RED" || bad "unhandled error laundered by a flake: rc=$RC $(cat "$T/qnbunhandled.out")"
grep -q $'test/q-nb2.test.ts\t[^\t]*\treal\tnonblocking' "$QL"/quarantine/outcomes-* && ok "quarantine: ...and the file that threw is recorded real" || bad "unhandled file not recorded real: $(cat "$QL"/quarantine/outcomes-* 2>/dev/null)"
rm -f "$FR/backend/typescript/test/q-nb2.test.ts"
reseed
OPENWOP_QUARANTINE=off run qoff shadow 0 0
grep -q "OPENWOP_VITEST_EXCLUDE_LIST=$FR/scripts/lib/load-sensitive-tests.txt" "$T/qoff.par" && ! grep -q 'q-' "$T/qoff.serial" && ok "OPENWOP_QUARANTINE=off: the hand list alone, as before ADR 1231" || bad "quarantine off: $(cat "$T/qoff.par") $(cat "$T/qoff.serial")"
unset OPENWOP_TRACEGATE_LEDGER
rm -f "$FR/scripts/lib/quarantine.mjs"

# 5. the real vitest config honours the list
BE="$ROOT/backend/typescript"
if [ -f "$BE/node_modules/vitest/vitest.mjs" ]; then
  with="$(cd "$BE" && OPENWOP_VITEST_NO_WAIT=1 OPENWOP_VITEST_EXCLUDE_LIST="$LIST" node node_modules/vitest/vitest.mjs list --filesOnly --json 2>/dev/null)"
  without="$(cd "$BE" && OPENWOP_VITEST_NO_WAIT=1 node node_modules/vitest/vitest.mjs list --filesOnly --json 2>/dev/null)"
  nw="$(printf '%s' "$with" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).length))')"
  nwo="$(printf '%s' "$without" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).length))')"
  for e in "${ENTRIES[@]}"; do
    grep -q "/backend/typescript/$e\"" <<<"$with" && bad "vitest config did NOT exclude $e"
    grep -q "/backend/typescript/$e\"" <<<"$without" || bad "without the env, vitest does not list $e"
  done
  [ "$((nwo - nw))" = "${#ENTRIES[@]}" ] && ok "vitest config: the env excludes exactly the ${#ENTRIES[@]} listed files ($nwo → $nw)" || bad "vitest config: $nwo files without, $nw with (expected a difference of ${#ENTRIES[@]})"
else
  echo "  SKIPPED the real vitest-config check: backend/typescript/node_modules is not installed"
fi

if [ "$fails" -gt 0 ]; then echo "test-serial-lane: $fails failure(s)" >&2; exit 1; fi
echo "test-serial-lane: all checks passed"
