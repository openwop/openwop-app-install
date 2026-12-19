#!/usr/bin/env bash
# ADR 1228 — behaviour test for the docs-only fast lane and merge-train's
# tolerance of docs-lane merges. Offline: throwaway git origins, a fake `gh`, a
# fake heavy slot, and seams for the ledger query and the gate.
#
#   1. qualification (scripts/lib/docs-lane.mjs qualify) — and a SABOTAGE: a copy
#      whose path rule accepts any extension must make these assertions fail;
#   2. selection (docs-lane.mjs affected) over a fake Tracegate module, and
#      (2b) over the REAL scripts/tracegate.mjs and a constructed v4 ledger;
#   3. the static block (scripts/lib/docs-lane-static.sh): extraction, refusals,
#      and check-adr-refs red on a duplicate ADR number in a real worktree;
#   4. scripts/docs-lane.sh end to end: merges a docs PR, refuses a code PR,
#      blames a red PR, tells a red main from a red PR;
#   5. merge-train.sh: lands without a re-gate when main moved only by a docs
#      merge no test reads; re-gates for a code move (and a SABOTAGED qualifier
#      that tolerates it is caught), for a doc a test reads, for a red static
#      check, and when the train changes the same doc.
set -euo pipefail
export OPENWOP_RELEASE_BUS=off
unset OPENWOP_TRAIN_RETRY_RED TRACEGATE_TRAIN_ID TRACEGATE_TRAIN_PRS TRACEGATE_TRAIN OPENWOP_TRAIN_VERDICT_CMD \
  OPENWOP_DOCSLANE_AFFECTED_CMD OPENWOP_DOCSLANE_GATE_CMD OPENWOP_DOCSLANE_INSTALL_CMD OPENWOP_TRAIN_DOCS_TOLERANCE
export OPENWOP_NODE_PIN=off
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/docs-lane-test.XXXXXX")"
WT=""
cleanup() { [ -z "$WT" ] || git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT; [ -z "${KEEP_TMP:-}" ] || trap - EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
G() { git -c user.email=t@t -c user.name=t -c commit.gpgsign=false "$@"; }

# ── 1. qualification ─────────────────────────────────────────────────────────
# qualify_cases <docs-lane.mjs> — prints one line per WRONG answer.
qualify_cases() {
  local mjs="$1" q="$TMP/q" base
  rm -rf "$q"; mkdir -p "$q"; cd "$q"; G init -q -b main .
  mkdir -p docs/adr src; echo a > docs/adr/0001-a.md; echo s > STATUS.md; echo r > README.md; echo x > src/x.ts
  G add -A; G commit -qm base; base=$(git rev-parse HEAD)
  expect() {   # expect <ok|no> <label> — the working tree's change vs base, committed on a throwaway branch
    local want="$1" label="$2" got
    G add -A >/dev/null 2>&1; G commit -qm "$label" >/dev/null 2>&1 || true
    if node "$mjs" qualify --root "$q" --base "$base" --head HEAD >/dev/null 2>&1; then got=ok; else got=no; fi
    [ "$got" = "$want" ] || echo "WRONG: $label → $got (want $want)"
    G reset -q --hard "$base"; G clean -qfdx
  }
  echo more >> docs/adr/0001-a.md; expect ok "modify an ADR"
  echo n > docs/adr/0002-new.md; expect ok "add an ADR"
  echo more >> STATUS.md; expect ok "modify root STATUS.md"
  # git keeps no empty directory, and each case ends in `clean -fdx`, so docs/sub
  # must be made here: without it the write failed and the case passed on STATUS.md alone.
  mkdir -p docs/sub; echo n > docs/sub/notes.md; echo more >> STATUS.md; expect ok "add a nested doc and touch STATUS.md"
  echo 'export const x = 1' > docs/adr/x.ts; expect no "a .ts file under docs/"
  echo more >> docs/adr/0001-a.md; echo y >> src/x.ts; expect no "a doc plus a .ts file"
  echo y >> src/x.ts; expect no "only a .ts file"
  echo n > docs/CLAUDE.md; expect no "CLAUDE.md under docs/"
  echo n > AGENTS.md; expect no "root AGENTS.md"
  echo n > CLAUDE.md; expect no "root CLAUDE.md"
  echo more >> README.md; expect no "root README.md (not a docs-lane path)"
  mkdir -p packs/p; echo n > packs/p/x.md; expect no "a .md under packs/"
  mkdir -p scripts; echo n > scripts/x.md; expect no "a .md under scripts/"
  mkdir -p docs/.hidden; echo n > docs/.hidden/x.md; expect no "a hidden path segment"
  echo n > docs/x.MD; expect no "an upper-case .MD"
  echo n > docs/x.json; expect no "a .json under docs/"
  G rm -q docs/adr/0001-a.md; expect no "a deleted doc"
  G mv docs/adr/0001-a.md docs/adr/0003-renamed.md; expect no "a renamed doc"
  printf '\x00\x01\x02binary' > docs/bin.md; expect no "a binary .md"
  ln -s ../src/x.ts docs/link.md; expect no "a symlink named .md"
  echo n > docs/exec.md; chmod +x docs/exec.md; expect no "an executable .md"
  expect no "an empty change"
  cd "$ROOT"
}
echo "▶ docs lane: qualification"
wrong="$(qualify_cases "$ROOT/scripts/lib/docs-lane.mjs")"
if [ -z "$wrong" ]; then ok "22 qualification cases answer as the rule says"; else bad "qualification: $wrong"; fi
# SABOTAGE: a qualifier whose path rule accepts any extension under docs/.
SAB="$TMP/sab"; mkdir -p "$SAB"; cp "$ROOT/scripts/lib/entry-module.mjs" "$SAB/"
sed 's#/\^\[\^/\]+\\\.md\$/\.test(base)#/^[^/]+$/.test(base)#' "$ROOT/scripts/lib/docs-lane.mjs" > "$SAB/sabotaged-docs-lane.mjs"
if cmp -s "$ROOT/scripts/lib/docs-lane.mjs" "$SAB/sabotaged-docs-lane.mjs"; then
  bad "the sabotage did not apply (the path rule moved?) — this test can no longer witness itself"
else
  swrong="$(qualify_cases "$SAB/sabotaged-docs-lane.mjs")"
  case "$swrong" in *"a .ts file under docs/"*) ok "SABOTAGE witnessed: a qualifier accepting docs/adr/x.ts is caught by these cases" ;;
    *) bad "SABOTAGE NOT caught: a qualifier accepting any extension passed every case ($swrong)" ;; esac
fi

# ── 2. selection over a fake Tracegate ───────────────────────────────────────
echo "▶ docs lane: selection (affected)"
S="$TMP/sel"; mkdir -p "$S/scripts/lib"; cd "$S"; G init -q -b main .
# P: the commit the fixture rows are classified at. Its scripts then change (or not) before base.
echo v1 > scripts/run.sh; echo v1 > scripts/other.sh; echo v1 > scripts/stable.sh
G add -A; G commit -qm classified; P=$(git rev-parse HEAD)
NOTANC=$(G commit-tree -m elsewhere "$(git rev-parse HEAD^{tree})")
echo v2 > scripts/run.sh
mkdir -p docs/adr backend/typescript/test/steward
for f in plain reader opq opqscope opqalways opqstale opqnone unclassified codechg opqrunchg opqnotanc; do echo "t $f" > "backend/typescript/test/$f.test.ts"; done
echo "spawnSync('bash', [join(ROOT, 'scripts', 'other.sh')])" > backend/typescript/test/opqunlisted.test.ts
echo "spawnSync('bash', ['scripts/stable.sh'])" > backend/typescript/test/opqrunok.test.ts
echo s > backend/typescript/test/steward/st.test.ts
echo a > docs/adr/0001-a.md; echo b > docs/notes.md
blob() { git hash-object "backend/typescript/test/$1.test.ts"; }
row() { printf 'backend/typescript/test/%s.test.ts\t%s\t%s\t%s\t%s\tfixture\n' "$1" "${5:-$(blob "$1")}" "${4:-$P}" "$3" "$2"; }
{ printf 'test\tblob\tat\truns\tscope\treason\n'
  row opq none -; row opqscope docs/adr/ -; row opqalways always -
  row opqstale none - "" 0000000000000000000000000000000000000000
  row opqnone none -
  row opqrunchg none scripts/run.sh       # its child script changed since P: void
  row opqunlisted none -                  # names scripts/other.sh, runs does not list it: void
  row opqnotanc none - "$NOTANC"          # classified at a commit off this history: void
  row opqrunok none scripts/stable.sh     # names and lists scripts/stable.sh, unchanged: holds
} > scripts/docs-lane-opaque.tsv
G add -A; G commit -qm base; SB=$(git rev-parse HEAD)
echo more >> docs/adr/0001-a.md; G commit -qam doc; SH=$(git rev-parse HEAD)
cat > "$TMP/fake-tracegate.mjs" <<'EOF'
// A Tracegate stand-in: decide() and footprintInputs() answer from FAKE_TG (JSON).
const cfg = JSON.parse(process.env.FAKE_TG);
export const LANES = { backend: { dir: 'backend/typescript' }, frontend: { dir: 'frontend/react' } };
export const allTestFiles = (ln) => (ln.name === 'backend' ? cfg.files : []);
export const lockHash = () => 'lock';
export const entryBar = (l) => ({ recentMiss: (cfg.suspended ?? []).includes(l) });
export function decide(f, H, node, lock, lane, opts) {
  if (!opts?.allowSubprocess) throw new Error('docs lane must pass allowSubprocess');
  const d = cfg.decide[f] ?? { run: false };
  return { run: !!d.run, reason: d.reason ?? 'reusable', subprocess: !!d.subprocess };
}
export const footprintInputs = (f) => new Set(cfg.reads[f] ?? []);
EOF
T=backend/typescript/test
FAKE_BASE="{\"files\":[\"$T/plain.test.ts\",\"$T/reader.test.ts\",\"$T/opq.test.ts\",\"$T/opqscope.test.ts\",\"$T/opqalways.test.ts\",\"$T/opqstale.test.ts\",\"$T/opqnone.test.ts\",\"$T/unclassified.test.ts\",\"$T/codechg.test.ts\",\"$T/opqrunchg.test.ts\",\"$T/opqunlisted.test.ts\",\"$T/opqnotanc.test.ts\",\"$T/opqrunok.test.ts\",\"$T/steward/st.test.ts\"],
 \"decide\":{\"$T/codechg.test.ts\":{\"run\":true,\"reason\":\"executed function f in src/x.ts\"},
   \"$T/opq.test.ts\":{\"subprocess\":true},\"$T/opqscope.test.ts\":{\"subprocess\":true},\"$T/opqalways.test.ts\":{\"subprocess\":true},
   \"$T/opqstale.test.ts\":{\"subprocess\":true},\"$T/opqnone.test.ts\":{\"subprocess\":true},\"$T/unclassified.test.ts\":{\"subprocess\":true},
   \"$T/opqrunchg.test.ts\":{\"subprocess\":true},\"$T/opqunlisted.test.ts\":{\"subprocess\":true},\"$T/opqnotanc.test.ts\":{\"subprocess\":true},\"$T/opqrunok.test.ts\":{\"subprocess\":true}},
 \"reads\":{\"$T/reader.test.ts\":[\"docs/adr\"],\"$T/plain.test.ts\":[\"docs/notes.md\",\"src/x.ts\"]}"
sel() { FAKE_TG="$FAKE_BASE$1}" OPENWOP_DOCSLANE_TRACEGATE="$TMP/fake-tracegate.mjs" node "$ROOT/scripts/lib/docs-lane.mjs" affected --root "$S" --base "$SB" --head "$SH" --lanes backend ${2:+--max "$2"}; }
out="$(sel '')" || true
has() { node -e 'const j=JSON.parse(process.argv[1]); process.exit((j.run?.backend??[]).includes(process.argv[2]) ? 0 : 1)' "$out" "$1"; }
for f in reader opqscope opqalways opqstale unclassified codechg opqrunchg opqunlisted opqnotanc; do
  has "$T/$f.test.ts" && ok "runs $f" || bad "does NOT run $f: $out"
done
for f in plain opq opqnone opqrunok; do
  has "$T/$f.test.ts" && bad "runs $f, which cannot see docs/adr/0001-a.md" || ok "skips $f"
done
why() { node -e 'const j=JSON.parse(process.argv[1]); console.log(j.reasons?.[process.argv[2]] ?? "")' "$out" "$1"; }
case "$(why "$T/opqrunchg.test.ts")" in *"changed since"*"scripts/run.sh"*) ok "...opqrunchg because the script its child runs changed since the row was classified" ;; *) bad "opqrunchg reason: $(why "$T/opqrunchg.test.ts")" ;; esac
case "$(why "$T/opqunlisted.test.ts")" in *"names scripts/other.sh"*) ok "...opqunlisted because it names a script its runs column does not list" ;; *) bad "opqunlisted reason: $(why "$T/opqunlisted.test.ts")" ;; esac
case "$(why "$T/opqnotanc.test.ts")" in *"not an ancestor"*) ok "...opqnotanc because it was classified at a commit off this history" ;; *) bad "opqnotanc reason: $(why "$T/opqnotanc.test.ts")" ;; esac
# SABOTAGE: a lane that never voids a row (rowVoid always says the row holds).
sed 's#^export function rowVoid(root, head, testFile, row, testText) {#&\n  return null;#' "$ROOT/scripts/lib/docs-lane.mjs" > "$SAB/sabotaged-novoid.mjs"
if cmp -s "$ROOT/scripts/lib/docs-lane.mjs" "$SAB/sabotaged-novoid.mjs"; then bad "the row-void sabotage did not apply (rowVoid moved?)"
else
  sout="$(FAKE_TG="$FAKE_BASE}" OPENWOP_DOCSLANE_TRACEGATE="$TMP/fake-tracegate.mjs" node "$SAB/sabotaged-novoid.mjs" affected --root "$S" --base "$SB" --head "$SH" --lanes backend)" || true
  if node -e 'const j=JSON.parse(process.argv[1]); process.exit((j.run?.backend??[]).includes(process.argv[2]) ? 1 : 0)' "$sout" "$T/opqrunchg.test.ts"; then
    ok "SABOTAGE witnessed: a lane that never voids a row skips opqrunchg (its child script changed) — 'runs opqrunchg' would red"
  else bad "SABOTAGE NOT witnessed: the no-void lane still ran opqrunchg"; fi
fi
has "$T/steward/st.test.ts" && bad "runs the steward lane with no lane suspended" || ok "no steward fallback while the lane is trusted"
out="$(sel ',"suspended":["backend"]')" || true
has "$T/steward/st.test.ts" && ok "a lane suspended by a Tracegate miss runs the steward lane too" || bad "suspended lane: no steward fallback: $out"
if sel '' 5 >/dev/null; then bad "a selection over --max did not refuse"; else ok "more than --max files is the train's work (exit 3)"; fi
if FAKE_TG='{"files":' OPENWOP_DOCSLANE_TRACEGATE="$TMP/fake-tracegate.mjs" node "$ROOT/scripts/lib/docs-lane.mjs" affected --root "$S" --base "$SB" --head "$SH" --lanes backend >/dev/null 2>&1; then
  bad "a ledger that cannot answer (bad module) did not refuse"; else ok "a ledger that cannot answer refuses (exit 3) — never fails open"; fi
printf 'bogus row\n' >> scripts/docs-lane-opaque.tsv; G commit -qam bad-tsv; SH2=$(git rev-parse HEAD); G reset -q --hard "$SH"
if FAKE_TG="$FAKE_BASE}" OPENWOP_DOCSLANE_TRACEGATE="$TMP/fake-tracegate.mjs" node "$ROOT/scripts/lib/docs-lane.mjs" affected --root "$S" --base "$SH" --head "$SH2" --lanes backend >/dev/null 2>&1; then
  bad "a non-docs change was accepted by affected"; else ok "affected re-qualifies its own input (a .tsv change refuses)"; fi
cd "$ROOT"
# Only the docs lane may ask decide() to look past an opaque subprocess.
users="$(grep -rl 'allowSubprocess' "$ROOT/scripts" "$ROOT/backend/typescript/src" 2>/dev/null | grep -v -e '/scripts/tracegate.mjs$' -e '/scripts/lib/docs-lane.mjs$' -e '/scripts/test-docs-lane.sh$' || true)"
[ -z "$users" ] && ok "allowSubprocess is used only by the docs lane (no gate passes it)" || bad "allowSubprocess used elsewhere: $users"
# The real classification parses, and names only test files that exist.
if DL_ROOT="$ROOT" node --input-type=module -e '
  const R = process.env.DL_ROOT;
  const { readOpaque } = await import(R + "/scripts/lib/docs-lane.mjs"); const fs = await import("node:fs");
  const m = readOpaque(fs.readFileSync(R + "/scripts/docs-lane-opaque.tsv", "utf8"));
  const missing = [...m.keys()].filter((f) => !fs.existsSync(R + "/" + f));
  if (missing.length) { console.error(missing.join(" ")); process.exit(1); }
  const { unlistedScript } = await import(R + "/scripts/lib/docs-lane.mjs");
  const unl = [...m].map(([f, r]) => [f, unlistedScript(R, "HEAD", f, r, fs.readFileSync(R + "/" + f, "utf8"))]).filter(([, u]) => u);
  if (unl.length) { console.error("runs misses a script the test names: " + unl.map(([f, u]) => f + " -> " + u).join("; ")); process.exit(1); }' 2>"$TMP/tsv.err"; then
  ok "scripts/docs-lane-opaque.tsv parses, every row names a real test file, and every row's runs lists each script its test names"
else bad "scripts/docs-lane-opaque.tsv: $(cat "$TMP/tsv.err")"; fi

# ── 2b. selection over the REAL Tracegate (no stand-in) ─────────────────────
# Real scripts/tracegate.mjs decide() (with allowSubprocess) and footprintInputs()
# over a constructed v4 ledger in a throwaway repo:
#   rd   opaque footprint that READ docs/adr        → decide() says "read input" → runs
#   kept non-opaque; newest footprint reads nothing, an OLDER kept one read the doc
#        → decide() reuses, footprintInputs() sees the doc → runs
#   on   opaque footprint, reads nothing, classified none → decide(allowSubprocess)
#        reuses → skipped (without allowSubprocess decide() refuses it)
#   pl   non-opaque, reads nothing → skipped
echo "▶ docs lane: selection over the real Tracegate"
R2="$TMP/realtg"; L2="$TMP/realtg-ledger"; mkdir -p "$R2"; cd "$R2"; G init -q -b main .
mkdir -p backend/typescript/test docs/adr scripts
echo '{}' > backend/typescript/package-lock.json
for f in rd kept on pl; do echo "t $f" > "backend/typescript/test/$f.test.ts"; done
echo a > docs/adr/0001-a.md
G add -A; G commit -qm old; RO=$(git rev-parse HEAD)
printf 'test\tblob\tat\truns\tscope\treason\nbackend/typescript/test/on.test.ts\t%s\t%s\t-\tnone\tfixture\n' "$(git hash-object backend/typescript/test/on.test.ts)" "$RO" > scripts/docs-lane-opaque.tsv
G add -A; G commit -qm base; RB=$(git rev-parse HEAD)
echo more >> docs/adr/0001-a.md; G commit -qam doc; RH=$(git rev-parse HEAD)
RTG_ENV=(OPENWOP_TRACEGATE_LEDGER="$L2" OPENWOP_TRACEGATE_ROOT="$R2" OPENWOP_TRACEGATE_TEST_LIST="$(printf 'backend/typescript/test/%s.test.ts\n' rd kept on pl)")
if env "${RTG_ENV[@]}" TG="$ROOT/scripts/tracegate.mjs" RO="$RO" RB="$RB" node --input-type=module -e '
  import fs from "node:fs"; import zlib from "node:zlib"; import crypto from "node:crypto"; import path from "node:path";
  const L = process.env.OPENWOP_TRACEGATE_LEDGER;
  const { lockHash, LANES } = await import(process.env.TG);
  const gz = (o) => zlib.gzipSync(JSON.stringify(o));
  const blob = (list) => { const h = crypto.createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 32);
    fs.mkdirSync(path.join(L, "blobs"), { recursive: true }); fs.writeFileSync(path.join(L, "blobs", h + ".json.gz"), gz(list)); return h; };
  const fp = (f, commit, ageH, reads, subprocess) => {
    const d = path.join(L, "fp", "backend", crypto.createHash("sha256").update(f).digest("hex").slice(0, 32));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, commit + ".json.gz"), gz({ v: 4, testFile: f, node: process.version, lock: lockHash(LANES.backend), commit,
      recordedAt: new Date(Date.now() - ageH * 3600e3).toISOString(), subprocess, loaded: blob([f]), reads: blob(reads), keys: {}, consts: [] }));
  };
  const T = "backend/typescript/test/";
  fp(T + "rd.test.ts", process.env.RB, 1, ["docs/adr"], true);
  fp(T + "kept.test.ts", process.env.RB, 1, [], false);
  fp(T + "kept.test.ts", process.env.RO, 500, ["docs/adr/0001-a.md"], false);
  fp(T + "on.test.ts", process.env.RB, 1, [], true);
  fp(T + "pl.test.ts", process.env.RB, 1, [], false);
' 2>"$TMP/realtg.err"; then :; else bad "could not build the real-Tracegate ledger: $(cat "$TMP/realtg.err")"; fi
rout="$(cd "$R2" && env "${RTG_ENV[@]}" node "$ROOT/scripts/lib/docs-lane.mjs" affected --root "$R2" --base "$RB" --head "$RH" --lanes backend 2>&1)" || true
rwhy() { node -e 'try { const j=JSON.parse(process.argv[1]); const f="backend/typescript/test/"+process.argv[2]+".test.ts"; console.log((j.run?.backend??[]).includes(f) ? "RUN " + (j.reasons?.[f] ?? "") : "SKIP"); } catch { console.log("UNPARSEABLE") }' "$rout" "$1"; }
case "$(rwhy rd)" in "RUN cannot reuse: read input docs/adr/0001-a.md") ok "real decide(): an opaque footprint that read docs/adr is selected (read input)" ;; *) bad "real tracegate rd: $(rwhy rd) — $rout" ;; esac
case "$(rwhy kept)" in "RUN a kept footprint read a changed doc") ok "real footprintInputs(): an older kept footprint that read the doc selects a file decide() would reuse" ;; *) bad "real tracegate kept: $(rwhy kept) — $rout" ;; esac
[ "$(rwhy on)" = SKIP ] && ok "real decide(allowSubprocess): an opaque file classified none, reading nothing, is skipped" || bad "real tracegate on: $(rwhy on) — $rout"
[ "$(rwhy pl)" = SKIP ] && ok "real decide(): a plain file that read nothing is skipped" || bad "real tracegate pl: $(rwhy pl) — $rout"
# ...and allowSubprocess is what lets `on` be asked about at all: without it, the real decide() refuses.
dno="$(env "${RTG_ENV[@]}" OPENWOP_TRACEGATE_MAX_AGE_HOURS=87600 TG="$ROOT/scripts/tracegate.mjs" RH="$RH" node --input-type=module -e '
  const tg = await import(process.env.TG);
  const f = "backend/typescript/test/on.test.ts", lock = tg.lockHash(tg.LANES.backend);
  const a = tg.decide(f, process.env.RH, process.version, lock, "backend"), b = tg.decide(f, process.env.RH, process.version, lock, "backend", { allowSubprocess: true });
  console.log(`${a.run}|${a.reason}|${b.run}`);' 2>&1)"
[ "$dno" = "true|opaque subprocess input|false" ] && ok "real decide() refuses an opaque footprint without allowSubprocess and reuses it with it" || bad "real decide allowSubprocess contrast: $dno"
cd "$ROOT"

# ── 3. the static block ──────────────────────────────────────────────────────
echo "▶ docs lane: static checks (docs-lane-static.sh)"
B="$ROOT/scripts/ci.sh"
blk="$(sed -n '/^# >>> static checks/,/^# <<< static checks/p' "$B")"
[ "$(grep -c '^# >>> static checks' "$B")" = 1 ] && [ "$(grep -c '^# <<< static checks' "$B")" = 1 ] && ok "ci.sh carries exactly one static-checks block" || bad "ci.sh static-checks markers missing or repeated"
grep -q 'scripts/check-adr-refs.mjs' <<<"$blk" && ok "the block runs check-adr-refs (the #6505 red)" || bad "check-adr-refs is not in the docs lane's static block"
for c in adr-rollup.mjs check-root-docs.mjs gen-feature-deps.mjs check-steward-probes.mjs; do
  grep -q "scripts/$c" <<<"$blk" && ok "the block runs $c" || bad "$c moved out of the docs lane's static block"
done
F="$TMP/static"; mkdir -p "$F/scripts"; cd "$F"; G init -q -b main .
mk_ci() {   # mk_ci <n checks> <one of them fails: 0|1> [markers: 1|0|2]
  { echo '#!/usr/bin/env bash'; echo 'echo before-block'
    [ "${3:-1}" = 0 ] || echo '# >>> static checks'
    [ "${3:-1}" != 2 ] || echo '# >>> static checks'
    # ci.sh's real shapes: `sc node …` (ADR 1252), `sc_in <dir> node …` and a bare `node …`.
    for i in $(seq 1 "$1"); do echo "step \"c$i\""
      case $((i % 3)) in 0) echo "sc node \"\$ROOT/scripts/c.mjs\" $i" ;; 1) echo "sc_in \"\$ROOT\" node \"\$ROOT/scripts/c.mjs\" $i" ;; *) echo "node \"\$ROOT/scripts/c.mjs\" $i" ;; esac
    done
    [ "${3:-1}" = 0 ] || echo '# <<< static checks'
    echo 'exit 99'; } > scripts/ci.sh
  echo "import { appendFileSync } from 'node:fs'; if (process.argv[2] === '3' && $2) process.exit(1); appendFileSync('ran.txt', process.argv[2] + '\\n');" > scripts/c.mjs
  rm -f ran.txt; G add -A >/dev/null; G commit -qm ci >/dev/null
}
mk_ci 4 0; if OPENWOP_DOCSLANE_STATIC_FLOOR=4 bash "$ROOT/scripts/lib/docs-lane-static.sh" "$F" >/dev/null 2>&1 && [ "$(wc -l < ran.txt | tr -d ' ')" = 4 ]; then ok "runs every check in the block, and only the block"; else bad "the block did not run as written"; fi
mk_ci 4 1; if OPENWOP_DOCSLANE_STATIC_FLOOR=4 bash "$ROOT/scripts/lib/docs-lane-static.sh" "$F" >/dev/null 2>&1; then bad "a red check in the block read as green"; else ok "a red check in the block is red"; fi
# c3 is `sc node …`: sc records the red and goes on (ci.sh's keep-going rule), and the lane is still red.
[ "$(cat ran.txt 2>/dev/null | tr '\n' ' ')" = "1 2 4 " ] && ok "...an sc-wrapped red is recorded, the remaining checks still run, and the lane ends red" || bad "keep-going: ran '$(cat ran.txt 2>/dev/null | tr '\n' ' ')' (want '1 2 4 ')"
mk_ci 4 0 0; if OPENWOP_DOCSLANE_STATIC_FLOOR=1 bash "$ROOT/scripts/lib/docs-lane-static.sh" "$F" >/dev/null 2>&1; then bad "missing markers read as green"; else ok "missing markers refuse (a lane with no checks is never green)"; fi
mk_ci 4 0 2; if OPENWOP_DOCSLANE_STATIC_FLOOR=1 bash "$ROOT/scripts/lib/docs-lane-static.sh" "$F" >/dev/null 2>&1; then bad "a doubled marker read as green"; else ok "a doubled marker refuses"; fi
mk_ci 2 0; if bash "$ROOT/scripts/lib/docs-lane-static.sh" "$F" >/dev/null 2>&1; then bad "a block below the floor read as green"; else ok "a block below the floor (20 checks) refuses"; fi
# The REAL ci.sh block: its sc-prefixed checks are counted (a count of bare
# `node` lines saw 1 of them and refused every run on main), and the count clears
# the default floor. A floor of 999 refuses before any check runs and prints the count.
real_n="$(OPENWOP_DOCSLANE_STATIC_FLOOR=999 bash "$ROOT/scripts/lib/docs-lane-static.sh" "$ROOT" 2>&1 >/dev/null | sed -n 's/.*runs only \([0-9]*\) checks.*/\1/p' || true)"
if [ -n "$real_n" ] && [ "$real_n" -ge 20 ]; then ok "the real ci.sh block counts $real_n checks, at or over the default floor of 20"; else bad "the real ci.sh block counts '${real_n:-?}' checks (want >= 20): the docs lane refuses on main"; fi
# ...and the floor still means something on that block: keep only its first 19
# checks and the lane refuses before running anything.
awk -v re='^[[:space:]]*((sc|sc_in[[:space:]]+[^[:space:]]+)[[:space:]]+)?(node|bash)[[:space:]]+(--test[[:space:]]+)?"[$]ROOT/scripts/' \
  '/^# >>> static checks/ { b = 1 } /^# <<< static checks/ { b = 0 } b && $0 ~ re { if (++k > 19) next } { print }' "$ROOT/scripts/ci.sh" > scripts/ci.sh
G add -A >/dev/null; G commit -qm trimmed >/dev/null
trim_out="$(bash "$ROOT/scripts/lib/docs-lane-static.sh" "$F" 2>&1)" && trim_rc=0 || trim_rc=$?
case "$trim_rc:$trim_out" in 1:*"runs only 19 checks (floor 20)"*) ok "the real block cut to 19 checks refuses at the floor" ;; *) bad "the real block cut to 19 checks: rc $trim_rc, $(tail -1 <<<"$trim_out")" ;; esac
cd "$ROOT"
# check-adr-refs, for real, on a real checkout: a duplicate ADR number is RED.
if git -C "$ROOT" rev-parse --verify -q HEAD >/dev/null && [ -d "$ROOT/docs/adr" ]; then
  WT="$TMP/wt"; git -C "$ROOT" worktree add -q --detach "$WT" HEAD >/dev/null 2>&1
  if ( cd "$WT" && node scripts/check-adr-refs.mjs >/dev/null 2>&1 ); then
    taken="$(ls "$WT/docs/adr" | grep -E '^[0-9]{4}-' | tail -1 | cut -c1-4)"
    printf '# ADR %s — a colliding decision\n\nStatus: Proposed\n' "$taken" > "$WT/docs/adr/$taken-docs-lane-collision.md"
    if ( cd "$WT" && node scripts/check-adr-refs.mjs >/dev/null 2>&1 ); then bad "check-adr-refs stayed green on a duplicate ADR $taken"; else ok "check-adr-refs is RED on a duplicate ADR number in a docs-only change (ADR $taken)"; fi
  else
    bad "check-adr-refs is red on a clean HEAD — cannot witness the duplicate case"
  fi
  git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true; WT=""
else
  echo "  (skipped the real check-adr-refs witness: not a git checkout with docs/adr)"
fi

# ── fixtures shared by 4 and 5: a throwaway origin, a fake gh and heavy slot ──
setup() {
  rm -rf "$TMP/origin.git" "$TMP/repo" "$TMP/repo-train" "$TMP/repo-train.lock" "$TMP/repo-docslane" "$TMP/repo-docslane.lock" "$TMP/bin" "$TMP/fake"
  mkdir -p "$TMP/bin" "$TMP/fake"
  G init -q --bare -b main "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
  cd "$TMP/repo"
  mkdir -p scripts/lib backend/typescript frontend/react docs/adr
  cp "$ROOT/scripts/docs-lane.sh" scripts/; cp "${TRAINER:-$ROOT/scripts/merge-train.sh}" scripts/merge-train.sh
  cp "$ROOT/scripts/lib/train-lock.sh" "$ROOT/scripts/lib/remote-gate-train.sh" "$ROOT/scripts/lib/entry-module.mjs" scripts/lib/
  cp "${QUALIFIER:-$ROOT/scripts/lib/docs-lane.mjs}" scripts/lib/docs-lane.mjs
  printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh
  echo '{}' > backend/typescript/package-lock.json; echo '{}' > frontend/react/package-lock.json
  printf 'node_modules/\n' > .gitignore
  echo base > base.txt; printf '# notes\n\nA\nB\nC\nD\n' > docs/notes.md; echo "# ADR 0001" > docs/adr/0001-a.md
  G add -A && G commit -qm base && G push -q origin main
  # pr1: code. pr2: docs only. pr3: docs that BREAK the gate. pr4: code + a doc. pr5: the train edits docs/notes.md.
  G checkout -q -b pr1 main; echo 1 > f1.txt; G add -A; G commit -qm pr1; G push -q origin pr1
  G checkout -q -b pr2 main; echo "more" >> docs/adr/0001-a.md; echo "# new" > docs/adr/0002-b.md; G add -A; G commit -qm pr2; G push -q origin pr2
  G checkout -q -b pr3 main; echo "BREAK" > docs/BREAK.md; G add -A; G commit -qm pr3; G push -q origin pr3
  G checkout -q -b pr4 main; echo 4 > f4.txt; echo x >> docs/notes.md; G add -A; G commit -qm pr4; G push -q origin pr4
  G checkout -q -b pr5 main; echo 5 > f5.txt; echo train-edit >> docs/notes.md; G add -A; G commit -qm pr5; G push -q origin pr5
  # prd: a docs-only branch. pr6: code that merged prd and then reverted its doc, so the
  # train's net diff leaves docs/notes.md alone, yet git's merge base with a main that
  # merges prd is prd itself: merging pr6 there REVERTS the doc. Only the merge-tree
  # check sees that the landed tree would not be the gated tree plus the docs.
  G checkout -q -b prd main; { echo "a docs-lane edit"; cat docs/notes.md; } > n.tmp; mv n.tmp docs/notes.md; G commit -qam prd; G push -q origin prd
  G checkout -q -b pr6 main; echo 6 > f6.txt; G add -A; G commit -qm pr6; G merge -q --no-ff --no-edit prd; G checkout -q main -- docs/notes.md; G commit -qm "pr6: revert the doc"; G push -q origin pr6
  G checkout -q main
  cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
[ "$1" = api ] && { echo '[]'; exit 0; }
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
    w="$FAKE_DIR/mergewt"; rm -rf "$w"
    git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pull request #$n" "origin/pr$n"
    git -C "$w" push -q origin main
    touch "$FAKE_DIR/merged-$n" ;;
esac
FAKE
  # The heavy slot: record the class, run the command.
  cat > "$TMP/bin/fake-heavy" <<'FAKE'
#!/usr/bin/env bash
cls=heavy; [ "$1" = --light ] && { cls=light; shift; }
echo "$cls $1" >> "$FAKE_DIR/heavy"; shift; [ "$1" = -- ] && shift
exec "$@"
FAKE
  # The docs-lane gate: red iff the checkout holds docs/BREAK.md, or FAKE_GATE_RED.
  cat > "$TMP/bin/fake-gate" <<'FAKE'
#!/usr/bin/env bash
echo "gate $(git -C "$1" rev-parse --short HEAD) list=$(tr '\n' ' ' < "$2")" >> "$FAKE_DIR/docs-gates"
[ ! -f "$1/docs/BREAK.md" ] || exit 1
[ "${FAKE_GATE_RED:-0}" = 0 ] || exit 1
exit 0
FAKE
  # The ledger: what FAKE_AFFECTED says (default: nothing reads the docs).
  cat > "$TMP/bin/fake-affected" <<'FAKE'
#!/usr/bin/env bash
echo "$1 $2 $3" >> "$FAKE_DIR/affected-calls"
[ "${FAKE_AFFECTED_FAIL:-0}" = 0 ] || { echo '{"ok":false,"why":"fake: ledger cannot answer"}'; exit 3; }
if [ -n "${FAKE_AFFECTED:-}" ]; then echo "$FAKE_AFFECTED"; else echo '{"ok":true,"run":{"backend":[]},"reasons":{}}'; fi
FAKE
  # The train's gate: green unless the tree has docs/BREAK.md; it moves main if asked.
  cat > "$TMP/bin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci")
    echo "train gate on $(git rev-parse --short HEAD)" >> "$FAKE_DIR/gates"
    n=$(wc -l < "$FAKE_DIR/gates" | tr -d ' ')
    if [ -n "${FAKE_MOVE_MAIN:-}" ] && [ "$n" = 1 ]; then
      w="$FAKE_DIR/mover"; rm -rf "$w"; git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
      case "$FAKE_MOVE_MAIN" in
        docs) { echo "a docs-lane edit"; cat "$w/docs/notes.md"; } > "$w/notes.tmp"; mv "$w/notes.tmp" "$w/docs/notes.md" ;;
        code) echo "peer code" > "$w/peer.txt" ;;
        docsmerge) git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pull request #99 (docs lane)" origin/prd ;;
      esac
      git -C "$w" add -A; git -C "$w" -c user.email=t@t -c user.name=t commit -qm "peer: $FAKE_MOVE_MAIN" 2>/dev/null || true
      git -C "$w" push -q origin main
    fi
    [ ! -f docs/BREAK.md ] || exit 1 ;;
esac
FAKE
  chmod +x "$TMP/bin/"*
}
run_lane() {
  ( cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" \
      OPENWOP_HEAVY="$TMP/bin/fake-heavy" OPENWOP_DOCSLANE_GATE_CMD='fake-gate "$1" "$2"' \
      OPENWOP_DOCSLANE_AFFECTED_CMD='fake-affected "$1" "$2" "$3"' OPENWOP_DOCSLANE_INSTALL_CMD=true \
      OPENWOP_DOCSLANE_DIR="$TMP/repo-docslane" OPENWOP_DOCSLANE_LOGS="$TMP/fake/logs" \
      bash scripts/docs-lane.sh "$@" > "$TMP/out" 2>&1; echo $? )
}
run_train() {
  ( cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" \
      OPENWOP_DOCSLANE_GATE_CMD='fake-gate "$1" "$2"' OPENWOP_DOCSLANE_AFFECTED_CMD='fake-affected "$1" "$2" "$3"' \
      RELEASE_FREEZE_REPO=fixture/repo OPENWOP_TRAIN_DIR="$TMP/repo-train" OPENWOP_TRAIN_FLAKE_CHECK=0 \
      bash scripts/merge-train.sh "$@" > "$TMP/out" 2>&1; echo $? )
}
landed() { git -C "$TMP/repo" fetch -q origin; git -C "$TMP/repo" ls-tree -r --name-only origin/main | tr '\n' ' '; }
ngates() { wc -l < "$TMP/fake/gates" 2>/dev/null | tr -d ' ' || echo 0; }

# ── 4. docs-lane.sh end to end ───────────────────────────────────────────────
echo "▶ docs lane: scripts/docs-lane.sh"
setup
rc=$(run_lane 2)
[ "$rc" = 0 ] && grep -q 'MERGED' "$TMP/out" && ok "a docs-only PR is gated and merged (exit 0)" || bad "docs PR: rc $rc, $(tail -4 "$TMP/out")"
case "$(landed)" in *docs/adr/0002-b.md*) ok "...its docs are on main" ;; *) bad "...its docs did not land" ;; esac
grep -q 'its tree is the gated tree' "$TMP/out" && ok "...and main's tree is the gated tree" || bad "...tree check not reported: $(tail -2 "$TMP/out")"
grep -q '^light docs-lane:#2' "$TMP/fake/heavy" && ok "...through the heavy slot as a LIGHT job" || bad "...not a light job: $(cat "$TMP/fake/heavy" 2>/dev/null)"
rc=$(run_lane 1)
[ "$rc" = 3 ] && ! [ -f "$TMP/fake/merged-1" ] && ok "a code PR is refused (exit 3) and not merged" || bad "code PR: rc $rc"
rc=$(run_lane 4)
[ "$rc" = 3 ] && ! [ -f "$TMP/fake/merged-4" ] && ok "a code-plus-doc PR is refused (exit 3)" || bad "code+doc PR: rc $rc"
rc=$(run_lane 3)
[ "$rc" = 1 ] && ! [ -f "$TMP/fake/merged-3" ] && ok "a docs PR that breaks the gate is RED (exit 1), not merged" || bad "red docs PR: rc $rc, $(tail -3 "$TMP/out")"
setup
rc=$(FAKE_GATE_RED=1 run_lane 2)
[ "$rc" = 4 ] && ! [ -f "$TMP/fake/merged-2" ] && ok "a gate red on bare main too is MAIN-RED (exit 4), not the PR's" || bad "main red: rc $rc, $(tail -3 "$TMP/out")"
rc=$(FAKE_AFFECTED_FAIL=1 run_lane 2)
[ "$rc" = 3 ] && ! [ -f "$TMP/fake/merged-2" ] && ok "a ledger that cannot answer sends the PR to the train (exit 3)" || bad "ledger refusal: rc $rc"
rc=$(run_lane --dry-run 2)
[ "$rc" = 0 ] && ! [ -f "$TMP/fake/merged-2" ] && grep -q 'DRY-RUN' "$TMP/out" && ok "a dry run qualifies and selects, and merges nothing" || bad "dry run: rc $rc, $(tail -2 "$TMP/out")"
rc=$(FAKE_AFFECTED='{"ok":true,"run":{"backend":["a","b","c","d","e","f"]},"reasons":{}}' run_lane 2)
[ "$rc" = 0 ] && grep -q '^heavy docs-lane:#2' "$TMP/fake/heavy" && ok "six selected files run as a HEAVY job, not light" || bad "heavy class: rc $rc, $(cat "$TMP/fake/heavy")"

# ── 5. merge-train.sh tolerance ──────────────────────────────────────────────
echo "▶ merge-train: a main moved only by docs-lane merges"
setup
rc=$(FAKE_MOVE_MAIN=docs run_train 1)
[ "$rc" = 0 ] && [ "$(ngates)" = 1 ] && ok "lands WITHOUT a re-gate (1 gate)" || bad "docs move: rc $rc, $(ngates) gates, $(tail -4 "$TMP/out")"
grep -q 'main moved only by docs-only merges' "$TMP/out" && ok "...and says why" || bad "...no tolerance message"
grep -q 'gated tree plus the docs-only merges' "$TMP/out" && ok "...and main's final tree is the gated tree plus exactly those docs" || bad "...final overlay check not reported: $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*) ok "...#1 is on main" ;; *) bad "...#1 did not land" ;; esac
grep -q 'docs-lane edit' <(git -C "$TMP/repo" show origin/main:docs/notes.md) && ok "...beside the docs merge" || bad "...the docs merge was lost"
[ -s "$TMP/fake/docs-gates" ] && ok "...after the static checks ran on the overlay" || bad "...without running the static checks on the overlay"

setup
rc=$(FAKE_MOVE_MAIN=code run_train 1)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "a CODE move re-gates as before (2 gates)" || bad "code move: rc $rc, $(ngates) gates, $(tail -3 "$TMP/out")"

# SABOTAGE: the same code move with a qualifier that accepts anything.
sed 's#^export function isDocPath(p) {#export function isDocPath(p) { return true;#' "$ROOT/scripts/lib/docs-lane.mjs" > "$SAB/sabotaged-any.mjs"
QUALIFIER="$SAB/sabotaged-any.mjs" setup
rc=$(FAKE_MOVE_MAIN=code run_train 1)
if [ "$(ngates)" = 1 ]; then ok "SABOTAGE witnessed: a qualifier that accepts code lets a code move skip the re-gate — the assertion above would red"
else bad "SABOTAGE NOT witnessed: a sabotaged qualifier still re-gated ($(ngates) gates) — the code-move case proves nothing"; fi
QUALIFIER=""

setup
rc=$(FAKE_MOVE_MAIN=docs FAKE_AFFECTED='{"ok":true,"run":{"backend":["backend/typescript/test/reader.test.ts"]},"reasons":{"backend/typescript/test/reader.test.ts":"a kept footprint read a changed doc"}}' run_train 1)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "a doc a train test READS forces the re-gate (2 gates)" || bad "doc read by a test: rc $rc, $(ngates) gates"
setup
rc=$(FAKE_MOVE_MAIN=docs FAKE_AFFECTED_FAIL=1 run_train 1)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "a ledger that cannot answer forces the re-gate" || bad "ledger fail: rc $rc, $(ngates) gates"
setup
rc=$(FAKE_MOVE_MAIN=docs FAKE_GATE_RED=1 run_train 1)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "a static check red on the overlay forces the re-gate" || bad "static red: rc $rc, $(ngates) gates"
setup
rc=$(FAKE_MOVE_MAIN=docs run_train 5)
[ "$(ngates)" = 2 ] && ok "a train that edits the same doc re-gates" || bad "same doc: rc $rc, $(ngates) gates, $(tail -3 "$TMP/out")"
setup
rc=$(FAKE_MOVE_MAIN=docs FAKE_AFFECTED='{"ok":true,"run":{"backend":["backend/typescript/test/steward/hist.test.ts"]},"reasons":{"backend/typescript/test/steward/hist.test.ts":"opaque subprocess reads always"}}' run_train 1)
[ "$rc" = 0 ] && [ "$(ngates)" = 1 ] && grep -q 'hist.test.ts' "$TMP/fake/docs-gates" && ok "a history reader (scope always) is RUN on the overlay, then the train lands" || bad "always reader: rc $rc, $(ngates) gates, $(cat "$TMP/fake/docs-gates" 2>/dev/null)"
# The merge-tree check: a train whose PR merged the docs branch and reverted it.
setup
rc=$(FAKE_MOVE_MAIN=docsmerge run_train 6)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && grep -q "git's merge of the train onto the new main" "$TMP/out" && ok "a train git would merge to a tree OTHER than the gated tree plus the docs re-gates (merge-tree check)" || bad "merge-tree case: rc $rc, $(ngates) gates, $(tail -3 "$TMP/out")"
# SABOTAGE (a): the merge-tree == overlay check always passes.
sed 's#^  \[ "\$mt" = "\$ov" \] || {#  true || {#' "$ROOT/scripts/merge-train.sh" > "$SAB/merge-train-no-mergetree.sh"
if cmp -s "$ROOT/scripts/merge-train.sh" "$SAB/merge-train-no-mergetree.sh"; then bad "the merge-tree sabotage did not apply (the check moved?)"
else
  TRAINER="$SAB/merge-train-no-mergetree.sh" setup
  rc=$(FAKE_MOVE_MAIN=docsmerge run_train 6)
  if [ "$rc" != 0 ] && [ "$(ngates)" = 1 ] && grep -q "is NOT the expected tree" "$TMP/out"; then ok "SABOTAGE (a) witnessed: without the merge-tree check the train lands on one gate and main is NOT the tree it vouched for (rc $rc) — the case above would red"
  else bad "SABOTAGE (a) NOT witnessed: rc $rc, $(ngates) gates — the merge-tree case proves nothing"; fi
fi
# SABOTAGE (b): any selected test may ride the overlay check, not only `always` history readers.
sed 's#/\^opaque subprocess reads always\$/\.test(r)#/./.test(r)#' "$ROOT/scripts/merge-train.sh" > "$SAB/merge-train-any-reason.sh"
if cmp -s "$ROOT/scripts/merge-train.sh" "$SAB/merge-train-any-reason.sh"; then bad "the always-filter sabotage did not apply (the rule moved?)"
else
  TRAINER="$SAB/merge-train-any-reason.sh" setup
  rc=$(FAKE_MOVE_MAIN=docs FAKE_AFFECTED='{"ok":true,"run":{"backend":["backend/typescript/test/reader.test.ts"]},"reasons":{"backend/typescript/test/reader.test.ts":"a kept footprint read a changed doc"}}' run_train 1)
  if [ "$(ngates)" = 1 ]; then ok "SABOTAGE (b) witnessed: a filter that lets any selected test through lets a doc a train test READS skip the re-gate — the reader case would red"
  else bad "SABOTAGE (b) NOT witnessed: $(ngates) gates — the reader case proves nothing"; fi
fi
TRAINER=""

setup
rc=$(FAKE_MOVE_MAIN=docs OPENWOP_TRAIN_DOCS_TOLERANCE=off run_train 1)
[ "$(ngates)" = 2 ] && ok "OPENWOP_TRAIN_DOCS_TOLERANCE=off restores the re-gate" || bad "off switch: $(ngates) gates"

# ── 6. the drain picks docs-only PRs into the lane, never into a train ──────
echo "▶ drain: docs-only PRs take the docs lane"
D="$TMP/drain"; rm -rf "$D"; mkdir -p "$D/bin" "$D/home/.config/openwop"
G init -q --bare -b main "$D/origin.git"; G clone -q "$D/origin.git" "$D/repo" 2>/dev/null
( cd "$D/repo" && mkdir -p scripts \
  && printf '#!/usr/bin/env bash\necho "TRAIN $*" >> "%s/train-called"\nexit 0\n' "$D" > scripts/merge-train.sh \
  && printf '#!/usr/bin/env bash\necho "$1" >> "%s/lane-called"\ncase "$1" in 7) echo "$1" >> "%s/merged"; exit 0 ;; 8) echo "docs-lane: #8 NOT-ELIGIBLE — fake"; exit 3 ;; 9) exit 1 ;; esac\nexit 3\n' "$D" "$D" > scripts/docs-lane.sh \
  && chmod +x scripts/*.sh && echo base > base.txt && G add -A && G commit -qm base && G push -q origin main && git remote set-head origin main >/dev/null 2>&1 )
cat > "$D/bin/gh" <<GHFAKE
#!/usr/bin/env bash
JSON='[{"number":3,"mergeable":"MERGEABLE","changedFiles":1,"baseRefName":"main","isDraft":false,"headRefOid":"h3","files":[{"path":"src/x.ts"}]},
 {"number":7,"mergeable":"MERGEABLE","changedFiles":1,"baseRefName":"main","isDraft":false,"headRefOid":"h7","files":[{"path":"docs/adr/0007-x.md"}]},
 {"number":8,"mergeable":"MERGEABLE","changedFiles":1,"baseRefName":"main","isDraft":false,"headRefOid":"h8","files":[{"path":"STATUS.md"}]},
 {"number":9,"mergeable":"MERGEABLE","changedFiles":1,"baseRefName":"main","isDraft":false,"headRefOid":"h9","files":[{"path":"docs/notes.md"}]}]'
case "\$*" in
  *"pr list"*)
    jqexpr=""; prev=""
    for a in "\$@"; do [ "\$prev" = "--jq" ] && jqexpr="\$a"; prev="\$a"; done
    gone="\$(cat "$D/merged" 2>/dev/null | paste -sd, -)"
    printf '%s' "\$JSON" | jq --arg gone ",\$gone," '[.[]|select((.number|tostring) as \$n|(\$gone|contains(","+\$n+","))|not)]' | jq -r "\$jqexpr" ;;
  *"pr view"*) case "\$*" in *" 9 "*) echo h9 ;; *) echo h0 ;; esac ;;
  *) exit 0 ;;
esac
GHFAKE
printf '#!/usr/bin/env bash\n[ "$*" = "run ci:quick" ] && { echo green; exit 0; }\nexit 0\n' > "$D/bin/npm"
printf '#!/usr/bin/env bash\nexit 1\n' > "$D/bin/gcloud"
printf '#!/usr/bin/env bash\n[ "$1" = --light ] && shift\nshift\n[ "$1" = -- ] && shift\nexec "$@"\n' > "$D/heavy"
chmod +x "$D/bin/"* "$D/heavy"
printf 'demo=%s\n' "$D/repo" > "$D/repos"
# ADR 1230 D2: the drain asks the machine preflight first and returns 4 when this
# Mac is unfit. The real preflight reads this Mac (and this test's fake gcloud
# exits 1), so it is stubbed fit here, as in test-drain-main-health.sh.
printf '#!/usr/bin/env bash\necho fit\n' > "$D/preflight"
drain_run() {
  local rc=0
  ( export PATH="$D/bin:$PATH" HOME="$D/home" OPENWOP_HEAVY="$D/heavy" OPENWOP_NIGHT_CONFIG="$D/repos" OPENWOP_DRAIN_LOGS="$D/reports" \
      OPENWOP_RELEASE_ENV="$D/none" OPENWOP_MAIN_HEALTH_WT="$D/health-wt" OPENWOP_DRAIN_PER_REPO=1 OPENWOP_RELEASE_BUS=off \
      OPENWOP_PREFLIGHT_MACHINE_CMD="bash $D/preflight"
    unset OPENWOP_DRAIN_SKIP OPENWOP_DRAIN_NEVER OPENWOP_CFG_DIR OPENWOP_LOG_DIR OPENWOP_PREFLIGHT_MACHINE
    bash "$ROOT/scripts/drain-backlog.sh" --repo demo > "$D/out" 2>&1 ) || rc=$?
  # A drain that stops early is a red case, never a silent `set -e` exit of this
  # whole test (that is how an exit 4 here reached the gate with no ✗ line).
  [ "$rc" -eq 0 ] || bad "drain-backlog.sh exited $rc: $(tail -5 "$D/out" | paste -sd'|' -)"
}
drain_run
lane="$( (cat "$D/lane-called" 2>/dev/null || true) | paste -sd" " -)"; train="$(cat "$D/train-called" 2>/dev/null || true)"
[ "$lane" = "7 8 9" ] && ok "the docs lane gets exactly the docs-only PRs (7 8 9), never the code PR" || bad "docs lane called for: '$lane' ($(tail -5 "$D/out"))"
case " $train " in *" 7 "*|*" 9 "*) bad "a train got a docs-lane PR: $train" ;; *) ok "neither the merged (#7) nor the red (#9) docs PR rides a train" ;; esac
case "$train" in *3*8*|*8*3*) ok "the code PR and the docs PR the lane refused (#8) ride the train" ;; *) bad "train: '$train'" ;; esac
grep -q "^demo	9	h9$" "$D/reports/drain-red.tsv" 2>/dev/null && ok "a red docs PR is parked at its head" || bad "red docs PR not parked: $(cat "$D/reports/drain-red.tsv" 2>/dev/null)"
rm -f "$D/lane-called" "$D/merged" "$D/train-called" "$D/reports/drain-red.tsv"
OPENWOP_DRAIN_DOCS_LANE=off drain_run
[ ! -s "$D/lane-called" ] && ok "OPENWOP_DRAIN_DOCS_LANE=off sends everything to the train" || bad "off switch still called the lane: $(cat "$D/lane-called")"

echo
echo "docs lane: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
