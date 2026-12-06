#!/usr/bin/env bash
# ADR 1233 D4 — behaviour test for the sharded vitest lane (item 13).
#
# A throwaway repo with six one-test files runs under the REAL vitest (borrowed
# from backend/typescript/node_modules), split into three shards. Proves:
#   - three shards merged with --merge-reports are GREEN, every file exactly once;
#   - fail CLOSED: a missing manifest or blob, a blob that is not the one its
#     manifest names, a shard from another node / lockfile / tree, a dropped or a
#     duplicated file, a dirty tree, or a wrong expected tree is NOT green;
#   - a red shard makes the merge red;
#   - the ci.sh hook is OFF by default (returns 10: run the lane as before), and
#     stays off under Tracegate enforce;
#   - a helper rebuilds a train's tree from origin (base + PR heads) to the same
#     tree; a tree holding a local commit cannot be sharded;
#   - job env is an allowlist of plain values (job data is never executed).
#
# --sabotage: the same checks against copies with one guard removed; each must go red.
set -uo pipefail
export OPENWOP_RELEASE_BUS=off
unset OPENWOP_GATE_POOL OPENWOP_VITEST_SHARDS OPENWOP_TRACEGATE_RECORD OPENWOP_PAYLOAD_AUDIT
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${VITEST_SHARD_SRC:-$ROOT}"
# vitest itself: this checkout's, else the main checkout's (a fresh worktree has no node_modules).
NM="${VITEST_SHARD_NODE_MODULES:-}"
if [ -z "$NM" ]; then
  for d in "$ROOT/backend/typescript/node_modules" "$(dirname "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)")/backend/typescript/node_modules"; do
    [ -f "$d/vitest/vitest.mjs" ] && { NM="$d"; break; }
  done
fi
[ -n "$NM" ] || { echo "test-vitest-shard: no vitest in backend/typescript/node_modules — npm ci first"; exit 1; }

if [ "${1:-}" = --sabotage ]; then
  S="$(mktemp -d "${TMPDIR:-/tmp}/vitest-shard-sab.XXXXXX")"; trap 'rm -rf "$S"' EXIT
  red=0; total=0
  sabotage() {
    total=$((total + 1)); rm -rf "$S/src"; mkdir -p "$S/src/scripts/lib"
    cp "$ROOT/scripts/vitest-shard.mjs" "$S/src/scripts/"; cp "$ROOT/scripts/lib/vitest-shard-hook.sh" "$ROOT/scripts/lib/gate-pool.mjs" "$S/src/scripts/lib/"
    perl -0pi -e "$3" "$S/src/scripts/$2"
    if cmp -s "$S/src/scripts/$2" "$ROOT/scripts/$2"; then echo "  sabotage '$1' did not apply"; return; fi
    if VITEST_SHARD_SRC="$S/src" VITEST_SHARD_NODE_MODULES="$NM" bash "$ROOT/scripts/test-vitest-shard.sh" > "$S/out" 2>&1; then echo "  ✗ sabotage '$1': stayed GREEN"
    else red=$((red + 1)); echo "  ✓ sabotage '$1': red ($(grep -c '✗' "$S/out") check(s))"; fi
  }
  echo "▶ vitest-shard sabotage witnesses"
  sabotage "toolchain/tree not compared" vitest-shard.mjs 's/const diff = compareFingerprints\(m, here\);/const diff = [];/'
  sabotage "a missing shard is skipped" vitest-shard.mjs 's/if \(!existsSync\(mf\)\) \{ problems\.push\(`shard \$\{i\}\/\$\{n\}: no manifest`\); continue; \}/if (!existsSync(mf)) continue;/'
  sabotage "blob digest not checked" vitest-shard.mjs 's/if \(!m\.blobSha \|\| sha256\(blob\) !== m\.blobSha\)/if (false)/'
  sabotage "coverage not checked" vitest-shard.mjs 's/if \(missing\.length\) problems\.push/if (false) problems.push/'
  sabotage "a red shard is ignored" vitest-shard.mjs 's/const red = manifests\.filter\(\(m\) => m\.rc !== 0\)/const red = manifests.filter(() => false)/'
  sabotage "lane ignores the pool switch" vitest-shard.mjs 's/if \(!\(n >= 2\) \|\| !pool\.poolOn\(\)\)/if (!(n >= 2))/'
  echo "vitest-shard sabotage: $red of $total red"
  [ "$red" -eq "$total" ]; exit
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/vitest-shard.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi; }
G() { git -c user.email=t@t -c user.name=t "$@"; }
VS="$SRC/scripts/vitest-shard.mjs"

R="$TMP/repo"; mkdir -p "$R/test"
for i in 1 2 3 4 5 6; do
  printf "import { test, expect } from 'vitest';\ntest('t%s', () => { expect(process.env.FAIL_F%s ? 0 : %s).toBe(%s); });\n" "$i" "$i" "$i" "$i" > "$R/test/f$i.test.ts"
done
printf "export default { test: { include: ['test/**/*.test.ts'] } };\n" > "$R/vitest.config.mjs"
echo '{"lockfileVersion":3}' > "$R/package-lock.json"; printf 'node_modules\n' > "$R/.gitignore"
( cd "$R" && G init -q -b main && G add -A && G commit -qm base ) >/dev/null
ln -s "$NM" "$R/node_modules"

shard() { node "$VS" run --dir "$R" --shard "$1/3" --out "$2" > "$TMP/run-$1.log" 2>&1; echo $?; }
merge() { node "$VS" merge --dir "$R" --total 3 --from "$1" "${@:2}" > "$TMP/merge.log" 2>&1; echo $?; }
mf() { node -e "const f=process.argv[1];const m=JSON.parse(require('fs').readFileSync(f));$2;require('fs').writeFileSync(f,JSON.stringify(m))" "$1"; }

echo "▶ three shards, one tree: merged GREEN"
O="$TMP/out"
for i in 1 2 3; do check "$(shard $i "$O")" 0 "shard $i/3 exit 0"; done
check "$(merge "$O")" 0 "merge is GREEN"
grep -q 'MERGED GREEN (3 shards, 6 files)' "$TMP/merge.log" && ok "  ...covering all 6 files once" || bad "  coverage line missing: $(tail -3 "$TMP/merge.log")"
total=$(node -e "let n=0;for(const i of [1,2,3])n+=JSON.parse(require('fs').readFileSync('$O/manifest-'+i+'.json')).files.length;console.log(n)")
check "$total" 6 "the shards' file lists add up to 6"

fresh_copy() { rm -rf "$TMP/o2"; cp -R "$O" "$TMP/o2"; }
echo "▶ fail closed"
fresh_copy; rm "$TMP/o2/manifest-2.json"; check "$(merge "$TMP/o2")" 3 "a missing shard manifest is INCOMPLETE (3)"
fresh_copy; rm "$TMP/o2/blob-3-3.json"; check "$(merge "$TMP/o2")" 3 "a missing blob is INCOMPLETE (3)"
fresh_copy; cp "$TMP/o2/blob-1-3.json" "$TMP/o2/blob-2-3.json"; check "$(merge "$TMP/o2")" 3 "a blob that is not its manifest's is refused"
fresh_copy; mf "$TMP/o2/manifest-2.json" "m.node='v22.0.0'"; check "$(merge "$TMP/o2")" 4 "a shard on another node version is NOT COMPARABLE (4)"
fresh_copy; mf "$TMP/o2/manifest-3.json" "m.lockSha='0'.repeat(64)"; check "$(merge "$TMP/o2")" 4 "a shard with another lockfile is refused"
fresh_copy; mf "$TMP/o2/manifest-1.json" "m.tree='0'.repeat(40)"; check "$(merge "$TMP/o2")" 4 "a shard of another tree is refused"
fresh_copy; mf "$TMP/o2/manifest-1.json" "m.vitest='0.0.1'"; check "$(merge "$TMP/o2")" 4 "a shard with another vitest is refused"
fresh_copy; mf "$TMP/o2/manifest-2.json" "m.files=m.files.slice(1)"; check "$(merge "$TMP/o2")" 4 "a file that ran in no shard is refused"
fresh_copy; mf "$TMP/o2/manifest-2.json" "m.files=[...m.files, JSON.parse(require('fs').readFileSync('$TMP/o2/manifest-1.json')).files[0]]"; check "$(merge "$TMP/o2")" 4 "a file that ran twice is refused"
check "$(merge "$O" --expect-tree 0000000000000000000000000000000000000000)" 4 "a wrong expected tree is refused"
echo dirty >> "$R/vitest.config.mjs"; check "$(shard 1 "$TMP/o3")" 1 "a shard refuses a dirty tree"; ( cd "$R" && git checkout -q vitest.config.mjs )

echo "▶ a red shard makes the merge red"
rm -rf "$TMP/o5"; mkdir "$TMP/o5"; cp "$O"/*-1* "$O"/manifest-1.json "$O"/*-3* "$O"/manifest-3.json "$TMP/o5/" 2>/dev/null
FAIL_F1=1 FAIL_F2=1 FAIL_F3=1 FAIL_F4=1 FAIL_F5=1 FAIL_F6=1 shard 2 "$TMP/o5" >/dev/null
check "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$TMP/o5/manifest-2.json')).rc)")" 1 "the red shard records exit 1"
check "$(merge "$TMP/o5")" 1 "the merge is RED"
fresh_copy; mf "$TMP/o2/manifest-3.json" "m.rc=137"; check "$(merge "$TMP/o2")" 1 "a shard whose process died (exit 137) is RED even when its blob reads green"

echo "▶ the ci.sh hook"
hook() { env "$@" bash -c ". '$SRC/scripts/lib/vitest-shard-hook.sh'; ROOT='$R'; vitest_shard_lane . ; echo rc=\$?" 2>&1 | tail -1; }
check "$(hook)" rc=10 "off by default: run the lane as before"
check "$(hook OPENWOP_VITEST_SHARDS=3)" rc=10 "  ...shards set but the pool off: still off"
check "$(hook OPENWOP_VITEST_SHARDS=3 OPENWOP_GATE_POOL=on TG_MODE=enforce)" rc=10 "  ...Tracegate selecting (enforce): not sharded"
check "$(hook OPENWOP_VITEST_SHARDS=3 OPENWOP_GATE_POOL=on TG_MODE=shadow OPENWOP_GATE_POOL_BUCKET=none FAKE=1 PATH=/usr/bin:/bin:$(dirname "$(command -v node)"))" rc=10 "  ...on, but no other ready machine (no bucket): not engaged"
out="$(cd "$R" && env -u OPENWOP_GATE_POOL OPENWOP_VITEST_SHARD_FORCE=1 OPENWOP_GATE_POOL_BUCKET=no-such-test-bucket PATH="/usr/bin:/bin:$(dirname "$(command -v node)")" node "$VS" lane --total 3 2>&1; echo "rc=$?")"
grep -q 'not engaged (needs OPENWOP_VITEST_SHARDS >= 2 and OPENWOP_GATE_POOL=on)' <<< "$out" && grep -q 'rc=10' <<< "$out" && ok "the lane itself refuses with the pool off, even forced" || bad "lane with the pool off: $(tail -2 <<< "$out" | tr '\n' ' ')"
grep -qF 'vitest_shard_lane "$dir" "$@" || rc=$?; [ "$rc" -eq 10 ] || return "$rc"' "$ROOT/scripts/ci.sh" && ok "ci.sh's tg_vitest calls the hook (tripwire)" || bad "ci.sh no longer calls vitest_shard_lane"

echo "▶ a helper rebuilds the coordinator's tree from origin"
O2="$TMP/origin.git"; G init -q --bare -b main "$O2"
( cd "$R" && G remote add origin "$O2" && G push -q origin main
  for n in 7 8; do G checkout -q -b "pr$n" main; echo "$n" > "p$n.txt"; G add -A; G commit -qm "pr$n"; G push -q origin "pr$n"; G update-ref "refs/pull/$n/head" HEAD; done
  G push -q origin 'refs/pull/*:refs/pull/*'
  G checkout -q --detach main
  for n in 7 8; do G merge -q --no-ff --no-edit -m "train: #$n (pr$n)" "pr$n"; done ) >/dev/null 2>&1
J() { node --input-type=module -e "const m = await import('$VS'); $1" "${@:2}" 2>&1; }
recipe="$(J "console.log(JSON.stringify(m.treeRecipe('$R')))")"
check "$(node -e "const r=JSON.parse(process.argv[1]);console.log(r.steps.map(s=>s.pr).join(','))" "$recipe")" "7,8" "the recipe is main plus #7 and #8"
G clone -q "$O2" "$TMP/helper" 2>/dev/null
check "$(J "console.log(m.rebuild('$TMP/helper', JSON.parse(process.argv[1])) === JSON.parse(process.argv[1]).tree)" "$recipe")" true "the helper's rebuilt tree IS the coordinator's"
( cd "$R" && echo local > local.txt && G add local.txt && G commit -qm "local work" ) >/dev/null
check "$(J "console.log(m.treeRecipe('$R'))")" null "a tree with a local commit cannot be sharded (null: run it here)"
ENVJS='console.log(JSON.stringify(m.jobEnv({OPENWOP_SKIP_TESTCONTAINERS: "1", PATH: "/evil", OPENWOP_VITEST_EXCLUDE_LIST: process.argv[1] + "/../x", NODE_OPTIONS: "--require /x"}, process.argv[1])))'
check "$(J "$ENVJS" "$R")" '{"OPENWOP_SKIP_TESTCONTAINERS":"1"}' "job env: an allowlist, no paths out of the repo"
BADJS='try { m.rebuild(process.argv[1], {base: "HEAD; rm -rf /", steps: [], tree: "x"}); console.log("ran") } catch (e) { console.log("refused") }'
check "$(J "$BADJS" "$TMP/helper")" refused "a malformed recipe is refused before any git runs"

echo
echo "vitest-shard: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
