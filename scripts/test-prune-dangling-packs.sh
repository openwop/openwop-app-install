#!/usr/bin/env bash
# Behaviour test for scripts/prune-dangling-packs.mjs (`npm run packs:prune`).
#
# Builds a throwaway pack dir and a throwaway examples/ dir, then asserts what
# the script removes, parks and leaves alone. Never touches ~/.openwop-packs:
# OPENWOP_PACK_DIR and OPENWOP_PRUNE_EXAMPLES_DIR point at the temp dirs.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$ROOT/scripts/prune-dangling-packs.mjs"
T="$(mktemp -d "${TMPDIR:-/tmp}/prune-packs-test.XXXXXX")"
trap 'rm -rf "$T"' EXIT

fails=0
ok()   { echo "  ok   $1"; }
bad()  { echo "  FAIL $1"; fails=$((fails + 1)); }
have() { if [ -e "$1" ] || [ -L "$1" ]; then ok "$2"; else bad "$2 (missing: $1)"; fi; }
gone() { if [ -e "$1" ] || [ -L "$1" ]; then bad "$2 (still there: $1)"; else ok "$2"; fi; }

pack() { # dir name kind version signing-json
  mkdir -p "$1"
  printf '{"name":"%s","kind":"%s","version":"%s"%s}\n' "$2" "$3" "$4" "${5:+,\"signing\":$5}" > "$1/pack.json"
}
V1='{"method":"ed25519","publicKeyRef":"k1","signatureRef":"pack.sig"}'
V2='{"keyId":"k1","scheme":"ed25519-canonical-json"}'

setup() {
  rm -rf "$T/packs" "$T/examples" "$T/src"
  mkdir -p "$T/packs" "$T/examples" "$T/src"
  pack "$T/examples/a" core.wf.a workflow-chain 1.2.0
  pack "$T/examples/b" core.wf.b workflow-chain 1.0.0
  pack "$T/examples/c" core.wf.c workflow-chain 1.0.0
  pack "$T/examples/d" core.wf.d workflow-chain 1.0.0
  P="$T/packs"
  pack "$P/core.wf.a" core.wf.a workflow-chain 1.0.0 "$V2"   # older than twin  → park
  pack "$P/core.wf.b" core.wf.b workflow-chain 1.0.0 "$V1"   # v1-signed        → park
  pack "$P/core.wf.c" core.wf.c workflow-chain 1.0.0 "$V2"   # current          → keep
  pack "$P/core.wf.d" core.wf.d workflow-chain 2.0.0 "$V2"   # newer than twin  → keep
  pack "$P/core.nodes" core.nodes node 0.1.0 "$V1"           # not a chain pack → keep
  pack "$P/core.wf.e.registry-1.0.0" core.wf.e workflow-chain 1.0.0 "$V1"  # already parked → keep
  pack "$T/src/mounted" core.wf.m workflow-chain 0.0.1 "$V1"
  ln -s "$T/src/mounted" "$P/core.wf.m"                      # a symlink (repo mount) → keep
  ln -s "$T/src/vanished" "$P/core.dangling"                 # dangling          → remove
}

run() { OPENWOP_PACK_DIR="$T/packs" OPENWOP_PRUNE_EXAMPLES_DIR="$T/examples" node "$SCRIPT" "$@" > "$T/out" 2>&1; echo $?; }

echo "prune-dangling-packs: --check reports and changes nothing"
setup
rc=$(run --check)
[ "$rc" = 1 ] && ok "--check exits 1" || bad "--check exit $rc"
grep -q 'core.wf.a@1.0.0 — older than examples/ 1.2.0' "$T/out" && ok "names the older pack" || bad "older pack not reported"
grep -q 'core.wf.b@1.0.0 — v1 signing (method, publicKeyRef, signatureRef)' "$T/out" && ok "names the v1 pack" || bad "v1 pack not reported"
grep -q '2 stale registry chain pack' "$T/out" && ok "counts exactly 2 stale" || bad "stale count wrong: $(cat "$T/out")"
have "$T/packs/core.wf.a" "--check leaves the older pack"
have "$T/packs/core.wf.b" "--check leaves the v1 pack"
have "$T/packs/core.dangling" "--check leaves the dangling link"

echo "prune-dangling-packs: a plain run removes dangling links and only REPORTS stale chain packs"
rc=$(run)
[ "$rc" = 0 ] && ok "plain run exits 0" || bad "plain run exit $rc: $(cat "$T/out")"
gone "$T/packs/core.dangling" "dangling link removed"
grep -q 'Left in place' "$T/out" && ok "says the stale packs were left" || bad "no left-in-place notice"
have "$T/packs/core.wf.a" "plain run leaves the older pack"
have "$T/packs/core.wf.b" "plain run leaves the v1 pack"

echo "prune-dangling-packs: --park-stale parks stale chain packs"
setup
rc=$(run --park-stale)
[ "$rc" = 0 ] && ok "run exits 0" || bad "run exit $rc: $(cat "$T/out")"
gone "$T/packs/core.dangling" "dangling link removed"
gone "$T/packs/core.wf.a" "older pack moved"
have "$T/packs/core.wf.a.registry-1.0.0" "older pack parked by version"
gone "$T/packs/core.wf.b" "v1 pack moved"
have "$T/packs/core.wf.b.registry-1.0.0/pack.json" "v1 pack parked with its files"
have "$T/packs/core.wf.c" "current pack kept"
have "$T/packs/core.wf.d" "newer pack kept"
have "$T/packs/core.nodes" "node pack kept (only chain packs are parked)"
have "$T/packs/core.wf.e.registry-1.0.0" "already-parked dir kept"
have "$T/packs/core.wf.m" "symlinked mount kept (only real dirs are parked)"
have "$T/src/mounted/pack.json" "mount target untouched"

echo "prune-dangling-packs: a second run is clean"
rc=$(run --check)
[ "$rc" = 0 ] && ok "--check exits 0 after the run" || bad "--check exit $rc: $(cat "$T/out")"

echo "prune-dangling-packs: an occupied park name is refused, never overwritten"
setup
pack "$T/packs/core.wf.b.registry-1.0.0" core.wf.b workflow-chain 1.0.0 "$V1"
echo keep > "$T/packs/core.wf.b.registry-1.0.0/marker"
rc=$(run --park-stale)
[ "$rc" = 1 ] && ok "collision exits 1" || bad "collision exit $rc"
have "$T/packs/core.wf.b" "colliding pack left in place"
have "$T/packs/core.wf.b.registry-1.0.0/marker" "existing parked dir not overwritten"
gone "$T/packs/core.wf.a" "the other stale pack still parked"

if [ "$fails" -gt 0 ]; then
  echo "✗ test-prune-dangling-packs: $fails failure(s)"
  exit 1
fi
echo "✓ test-prune-dangling-packs: all cases pass"
