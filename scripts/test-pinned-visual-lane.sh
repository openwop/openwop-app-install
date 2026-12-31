#!/usr/bin/env bash
# Behaviour test for ADR 1210 D1, the pinned visual lane:
#   A. the baseline-set ratchet (scripts/check-pinned-baselines.mjs) against fixture
#      trees shaped like openwop-app (pairs), decktalk (-pinned only) and kicktodo
#      (-darwin only), plus a spec with no baselines, an orphan directory, a stale
#      lock entry, a re-recorded -darwin image and an adopter brand-snapshots/ root;
#   B. the lane finder (scripts/lib/pinned-lane.sh) against a stub docker and a stub
#      browser probe: honour an explicit endpoint, find a running container, start
#      one, and refuse with ONE line naming the cause. It never stops, restarts or
#      removes a container;
#   C. ci.sh's own code (the block between `# >>> pinned visual lane` and
#      `# <<< pinned visual lane`, and the e2e result tail), extracted, not copied:
#      the visual specs are held out when the lane is down, the gate then fails once
#      with one line, and OPENWOP_CI_E2E_VISUAL=0 prints SKIPPED.
# Offline: no Docker, no browser, no Playwright.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECK="$ROOT/scripts/check-pinned-baselines.mjs"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-pinned-lane.XXXXXX")"
trap 'rm -rf "$T"' EXIT
fails=0
ok() { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1" >&2; fails=$((fails + 1)); }
expect() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# ── A. the ratchet ───────────────────────────────────────────────────────────
mkrepo() { # DIR → a fixture repo with two visual specs and one plain spec
  mkdir -p "$1/frontend/react/e2e"
  printf "await expect(p).toHaveScreenshot('a.png');\n" >"$1/frontend/react/e2e/vis-one.spec.ts"
  printf "await expect(p).toHaveScreenshot ('b.png');\n" >"$1/frontend/react/e2e/vis-two.spec.ts"
  printf "await expect(p).toBeVisible();\n" >"$1/frontend/react/e2e/plain.spec.ts"
}
png() { mkdir -p "$(dirname "$1")"; printf '%s' "${2:-img}" >"$1"; }
run_check() { node "$CHECK" --root "$1" "${@:2}" >"$T/out" 2>&1; }

echo "A. baseline-set ratchet"
expect "the real tree meets the contract" 'node "$CHECK" >"$T/out" 2>&1'
expect "--list-visual-specs names the real visual specs" \
  '[ "$(node "$CHECK" --list-visual-specs | paste -s -d, -)" = "design-system.spec.ts,route-snapshots.spec.ts" ]'

R="$T/pairs"; mkrepo "$R"
for s in vis-one vis-two; do png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-darwin.png" d; png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-pinned.png" p; done
node "$CHECK" --root "$R" --write >/dev/null
expect "pairs with a written lock pass" 'run_check "$R"'
expect "--list-visual-specs finds specs by toHaveScreenshot, not by name" \
  '[ "$(node "$CHECK" --root "$R" --list-visual-specs | paste -s -d, -)" = "vis-one.spec.ts,vis-two.spec.ts" ]'

R="$T/decktalk"; mkrepo "$R"
for s in vis-one vis-two; do png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-pinned.png" p; done
expect "a -pinned-only set (decktalk) passes: -darwin twins are optional" 'run_check "$R"'

R="$T/kicktodo"; mkrepo "$R"
for s in vis-one vis-two; do png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-darwin.png" d; done
expect "a -darwin-only set (kicktodo) fails" '! run_check "$R"'
expect "  … listing each missing -pinned file" 'grep -q "vis-one.spec.ts-snapshots/x-chromium-pinned.png: missing" "$T/out" && grep -q "vis-two.spec.ts-snapshots/x-chromium-pinned.png: missing" "$T/out"'
expect "  … and naming the command that records them" 'grep -q "scripts/e2e-pinned-baselines.sh" "$T/out"'

R="$T/nodir"; mkrepo "$R"
png "$R/frontend/react/e2e/vis-one.spec.ts-snapshots/x-chromium-pinned.png" p
expect "a visual spec with no baseline directory fails" '! run_check "$R" && grep -q "vis-two.spec.ts: asserts screenshots but has no baseline directory" "$T/out"'

R="$T/nopinned"; mkrepo "$R"
png "$R/frontend/react/e2e/vis-one.spec.ts-snapshots/x-chromium-pinned.png" p
mkdir -p "$R/frontend/react/e2e/vis-two.spec.ts-snapshots"
expect "a visual spec whose directory holds no -pinned image fails" '! run_check "$R" && grep -q "vis-two.spec.ts: no -pinned baselines" "$T/out"'

R="$T/orphan"; mkrepo "$R"
for s in vis-one vis-two gone; do png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-pinned.png" p; done
expect "a baseline directory no visual spec asserts fails" '! run_check "$R" && grep -q "gone.spec.ts-snapshots/: no visual spec" "$T/out"'

R="$T/rerecorded"; cp -R "$T/pairs" "$R"
png "$R/frontend/react/e2e/vis-one.spec.ts-snapshots/x-chromium-darwin.png" changed
expect "a -darwin twin re-recorded without its -pinned image fails (ADR 0863 D9)" '! run_check "$R" && grep -q "changed after its -pinned twin" "$T/out"'

R="$T/stale"; cp -R "$T/pairs" "$R"
rm "$R/frontend/react/e2e/vis-one.spec.ts-snapshots/x-chromium-darwin.png"
expect "a lock entry whose -darwin image was retired is a note, not a failure" 'run_check "$R" && grep -q "note: vis-one.spec.ts-snapshots/x-chromium: stale \"darwin\" lock entry" "$T/out"'

R="$T/brand"; cp -R "$T/kicktodo" "$R"
for s in vis-one vis-two; do png "$R/frontend/react/e2e/brand-snapshots/$s.spec.ts-snapshots/x-chromium-pinned.png" p; done
expect "an adopter brand-snapshots/ root is the one checked (upstream dirs beside it are not read)" 'run_check "$R"'
rm "$R/frontend/react/e2e/brand-snapshots/vis-two.spec.ts-snapshots/x-chromium-pinned.png"
expect "  … and is held to the contract" '! run_check "$R" && grep -q "e2e/brand-snapshots/vis-two.spec.ts-snapshots/: no -pinned\|vis-two.spec.ts: no -pinned baselines in e2e/brand-snapshots/" "$T/out"'

# A fork's two same-named sets (kicktodo#182): top-level images synced from upstream
# and its own brand-snapshots/ images, same names, different bytes. The fork's older
# checker (the pre-D1 check-pinned-baselines.mjs, still in kicktodo) hashes only the
# TOP-LEVEL set under lock.darwin and reports any darwin key it has no image for.
# OLD below is that checker's lock logic, verbatim in effect.
cat >"$T/old-check.mjs" <<'EOF2'
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const E2E = join(process.argv[2], 'frontend/react/e2e');
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const pairs = new Map();
for (const d of readdirSync(E2E).filter((n) => n.endsWith('-snapshots')))
  for (const f of readdirSync(join(E2E, d))) {
    const m = /^(.*)-(darwin|pinned)\.png$/.exec(f); if (!m) continue;
    const k = `${d}/${m[1]}`; pairs.set(k, { ...pairs.get(k), [m[2]]: join(E2E, d, f) });
  }
const lock = existsSync(join(E2E, 'pinned-baselines.lock.json')) ? JSON.parse(readFileSync(join(E2E, 'pinned-baselines.lock.json'), 'utf8')).darwin ?? {} : {};
const bad = [];
for (const [k, p] of pairs) {
  if (!p.darwin || !p.pinned) bad.push(`${k}: twin missing`);
  else if (!lock[k]) bad.push(`${k}: not in lock`);
  else if (lock[k] !== sha(p.darwin)) bad.push(`${k}: darwin changed`);
}
for (const k of Object.keys(lock)) if (!pairs.has(k)) bad.push(`${k}: lock entry names no image`);
if (bad.length) { console.error(bad.join('\n')); process.exit(1); }
EOF2
old_check() { node "$T/old-check.mjs" "$1" >"$T/old" 2>&1; }
R="$T/fork"; mkrepo "$R"
for s in vis-one vis-two; do
  png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-darwin.png" upstream-d; png "$R/frontend/react/e2e/$s.spec.ts-snapshots/x-chromium-pinned.png" upstream-p
done
LOCKF="$R/frontend/react/e2e/pinned-baselines.lock.json"
BLOCKF="$R/frontend/react/e2e/brand-snapshots/pinned-baselines.lock.json"
node "$CHECK" --root "$R" --write >/dev/null 2>&1 || true   # upstream's lock, as synced into the fork
cp "$LOCKF" "$T/upstream-lock"
for s in vis-one vis-two; do
  png "$R/frontend/react/e2e/brand-snapshots/$s.spec.ts-snapshots/x-chromium-darwin.png" brand-d; png "$R/frontend/react/e2e/brand-snapshots/$s.spec.ts-snapshots/x-chromium-pinned.png" brand-p
done
# 2026-12-20: the brand root's hashes live in the ADOPTER-OWNED brand lock, so a fork
# never edits upstream's lock (a 5th sync edit and a conflict on every sync, KickTodo fcee35934).
expect "fork with no brand lock yet: brand pairs are \"not recorded\" in the adopter-owned lock, never \"changed\"" \
  '! run_check "$R" && grep -q "x-chromium: not in e2e/brand-snapshots/pinned-baselines.lock.json" "$T/out" && ! grep -q "changed after" "$T/out"'
node "$CHECK" --root "$R" --write >/dev/null 2>&1 || true
expect "fork, same names / different bytes: --write writes e2e/brand-snapshots/pinned-baselines.lock.json and the ratchet passes" 'run_check "$R" && [ -f "$BLOCKF" ]'
expect "  … and leaves upstream's lock byte-identical (no sync conflict)" 'cmp -s "$LOCKF" "$T/upstream-lock"'
expect "  … so the fork's older top-level checker still passes" 'old_check "$R"'
expect "  … the brand lock holds only the brand hashes, under \"darwin\"" \
  'node -e "const b=require(process.argv[1]),u=require(process.argv[2]);process.exit(Object.keys(b.darwin).length===2&&b.darwin[\"vis-one.spec.ts-snapshots/x-chromium\"]!==u.darwin[\"vis-one.spec.ts-snapshots/x-chromium\"]&&!u.brandDarwin?0:1)" "$BLOCKF" "$LOCKF"'
# Compatibility: a fork whose brand hashes are still in upstream's lock (brandDarwin, or
# the first D1 cut's "darwin" keying) passes until --write moves them.
rm "$BLOCKF"
node -e "const f=process.argv[1],l=require(f),b={};const c=require('crypto'),fs=require('fs');for(const s of ['vis-one','vis-two'])b[s+'.spec.ts-snapshots/x-chromium']=c.createHash('sha256').update(fs.readFileSync(process.argv[2]+'/'+s+'.spec.ts-snapshots/x-chromium-darwin.png')).digest('hex');l.brandDarwin=b;fs.writeFileSync(f,JSON.stringify(l))" "$LOCKF" "$R/frontend/react/e2e/brand-snapshots"
expect "a fork still on upstream's lock (\"brandDarwin\") is read until it moves" 'run_check "$R"'
node -e "const f=process.argv[1],l=require(f);l.darwin=l.brandDarwin;delete l.brandDarwin;require('fs').writeFileSync(f,JSON.stringify(l))" "$LOCKF"
expect "an old-keyed lock (brand hashes under \"darwin\") is read, with a note, not a \"changed\" report" \
  'run_check "$R" && grep -q "recorded under \"darwin\" (old keying)" "$T/out" && ! grep -q "changed after" "$T/out"'
node "$CHECK" --root "$R" --write >/dev/null 2>&1 || true
expect "  … and --write moves it into the brand lock" '[ -f "$BLOCKF" ] && run_check "$R" && ! grep -q "old keying" "$T/out"'
png "$R/frontend/react/e2e/brand-snapshots/vis-one.spec.ts-snapshots/x-chromium-darwin.png" brand-d2
expect "a brand -darwin re-recorded without its -pinned twin still fails as changed" '! run_check "$R" && grep -q "brand-snapshots/vis-one.spec.ts-snapshots/x-chromium: the -darwin image changed" "$T/out"'

# ── B. the lane finder ───────────────────────────────────────────────────────
echo "B. lane finder"
WANT="$(node -e "process.stdout.write(require('$ROOT/frontend/react/e2e/pinned-browser.json').browserVersion)")"
REF="$(node -e "const j=require('$ROOT/frontend/react/e2e/pinned-browser.json');process.stdout.write(j.image.split(':')[0]+'@'+j.digest)")"
BIN="$T/bin"; NODEONLY="$T/nodeonly"; mkdir -p "$BIN" "$NODEONLY"
# The system dirs the sandboxes keep on PATH. Where they hold a real docker (a
# Linux gate VM has /usr/bin/docker), "no Docker" would find it, so mirror the
# dirs without it.
SYSPATH=/usr/bin:/bin:/usr/sbin
if [ -e /usr/bin/docker ] || [ -e /bin/docker ] || [ -e /usr/sbin/docker ]; then
  SYS="$T/sys"; mkdir -p "$SYS"
  for d in /usr/sbin /bin /usr/bin; do
    for f in "$d"/*; do case "${f##*/}" in docker|docker-*) continue ;; esac; ln -sfn "$f" "$SYS/${f##*/}" 2>/dev/null || true; done
  done
  SYSPATH="$SYS"
fi
ln -s "$(command -v node)" "$NODEONLY/node"; ln -s "$(command -v node)" "$BIN/node"
CALLS="$T/docker-calls"
cat >"$BIN/docker" <<'EOF'
#!/bin/sh
echo "$*" >>"$CALLS"; echo "$*" >>"$ALLCALLS"
case "$1" in
  info) exit "${STUB_INFO_RC:-0}" ;;
  # STUB_PS lines are name|full image ref|ports. Like the real CLI, `ps` drops a
  # digest-pinned image's digest and only `inspect` shows it.
  ps) if [ "$2" = "-a" ]; then printf '%b' "${STUB_PS_ALL:-}"; else printf '%b' "${STUB_PS:-}" | sed 's/@sha256:[0-9a-f]*|/|/'; fi ;;
  inspect) printf '%b' "${STUB_PS:-}" | awk -F'|' -v n="$4" '$1 == n { print $2; found = 1 } END { exit !found }' ;;
  run) [ "${STUB_RUN_RC:-0}" = 0 ] || { echo "Error response from daemon: pull access denied" >&2; exit 1; }; echo deadbeef ;;
  *) echo "stub docker: unexpected $1" >&2; exit 9 ;;
esac
EOF
cat >"$T/probe" <<'EOF'
#!/bin/sh
# $1 = ws://127.0.0.1:<port>/ ; STUB_PROBE: ok | down | "<version>"
case "${STUB_PROBE:-down}" in
  ok) printf '%s' "$STUB_WANT" ;;
  down) echo "connect ECONNREFUSED $1" >&2; exit 1 ;;
  *) printf '%s' "$STUB_PROBE" ;;
esac
EOF
chmod +x "$BIN/docker" "$T/probe"
ALLCALLS="$T/docker-calls-all"; : >"$ALLCALLS"
export CALLS ALLCALLS STUB_WANT="$WANT"
resolve() { # runs pinned_lane_resolve in a clean subshell; prints WS|HOW|BLOCKED
  ( unset OPENWOP_E2E_PINNED_WS; PATH="$1:$SYSPATH"; shift
    export OPENWOP_E2E_PINNED_START_TIMEOUT_S=2 "$@" OPENWOP_PINNED_PROBE="$T/probe" OPENWOP_GATE_PORT_DIR="$T/ports" OPENWOP_E2E_PINNED_POLL_S=1
    . "$ROOT/scripts/lib/pinned-lane.sh"
    rc=0; pinned_lane_resolve "$ROOT" 2>/dev/null || rc=$?
    printf '%s|%s|%s|%s\n' "$rc" "$PINNED_LANE_WS" "$PINNED_LANE_HOW" "$PINNED_LANE_BLOCKED" ) >"$T/res"
}
field() { cut -d'|' -f"$1" "$T/res"; }
: >"$CALLS"

resolve "$NODEONLY" X=1
expect "no Docker: refused, naming it" '[ "$(field 1)" = 1 ] && field 4 | grep -q "^Docker is not installed"'

resolve "$BIN" STUB_INFO_RC=1
expect "Docker daemon down: refused, naming it" '[ "$(field 1)" = 1 ] && field 4 | grep -q "daemon is not answering"'

: >"$CALLS"
resolve "$BIN" "STUB_PS=owci-pinned-pro48|$REF|127.0.0.1:3200->3000/tcp\n" STUB_PROBE=ok
expect "a running owci-pinned-* container on the pinned digest is found" '[ "$(field 1)" = 0 ] && [ "$(field 2)" = "ws://127.0.0.1:3200/" ] && [ "$(field 3)" = "found owci-pinned-pro48" ]'
expect "  … and nothing is started" '! grep -q "^run" "$CALLS"'

: >"$CALLS"
resolve "$BIN" "STUB_PS=owci-pinned-pro48|$REF|127.0.0.1:3200->3000/tcp\n" STUB_PROBE=147.0.0.1
expect "a found container serving another browser version is refused, naming both versions" \
  '[ "$(field 1)" = 1 ] && field 4 | grep -q "is 147.0.0.1, not the pinned $WANT" && ! grep -q "^run" "$CALLS"'

: >"$CALLS"
resolve "$BIN" "STUB_PS=owci-pinned-4242|$REF|127.0.0.1:3300->3000/tcp\nother|$REF|127.0.0.1:3301->3000/tcp\nowci-pinned-old|mcr.microsoft.com/playwright@sha256:0000|127.0.0.1:3302->3000/tcp\n" \
  STUB_PROBE=ok OPENWOP_E2E_PINNED_NAME=owci-pinned-test
expect "no usable container (generator's numbered one, wrong name, wrong digest): one is started" \
  '[ "$(field 1)" = 0 ] && [ "$(field 3)" = "started owci-pinned-test" ]'
P="$(field 2 | sed -nE 's|^ws://127.0.0.1:([0-9]+)/$|\1|p')"
expect "  … with the documented recipe: pinned digest, --rm, loopback port = the endpoint" \
  'grep -q "^run -d --rm --name owci-pinned-test --platform linux/amd64 --init -p 127.0.0.1:$P:3000 $REF " "$CALLS"'

resolve "$BIN" STUB_RUN_RC=1 OPENWOP_E2E_PINNED_NAME=owci-pinned-test
expect "docker run fails: refused with docker's own reason" '[ "$(field 1)" = 1 ] && field 4 | grep -q "docker run .* failed: Error response from daemon: pull access denied"'

resolve "$BIN" STUB_PROBE=down OPENWOP_E2E_PINNED_START_TIMEOUT_S=1 OPENWOP_E2E_PINNED_NAME=owci-pinned-test
expect "started but never answers: refused after the timeout, naming docker logs" \
  '[ "$(field 1)" = 1 ] && field 4 | grep -q "started owci-pinned-test but within 1s no browser answers.*docker logs owci-pinned-test"'

: >"$CALLS"
resolve "$BIN" "STUB_PS_ALL=owci-pinned-test\n" OPENWOP_E2E_PINNED_NAME=owci-pinned-test
expect "a stopped container holding the name is reported, never removed" \
  '[ "$(field 1)" = 1 ] && field 4 | grep -q "docker rm -f owci-pinned-test" && ! grep -q "^run" "$CALLS"'

: >"$CALLS"
resolve "$BIN" OPENWOP_E2E_PINNED_WS=ws://127.0.0.1:3999/ STUB_PROBE=ok
expect "an explicit OPENWOP_E2E_PINNED_WS is honoured, docker untouched" \
  '[ "$(field 1)" = 0 ] && [ "$(field 2)" = "ws://127.0.0.1:3999/" ] && [ "$(field 3)" = env ] && [ ! -s "$CALLS" ]'
resolve "$BIN" OPENWOP_E2E_PINNED_WS=ws://127.0.0.1:3999/ STUB_PROBE=down "STUB_PS=owci-pinned-pro48|$REF|127.0.0.1:3200->3000/tcp\n"
expect "a dead explicit endpoint is refused, never swapped for another container" \
  '[ "$(field 1)" = 1 ] && field 4 | grep -q "^OPENWOP_E2E_PINNED_WS is set but no browser answers at ws://127.0.0.1:3999/" && [ ! -s "$CALLS" ]'

expect "the finder never stops, restarts, kills or removes a container (every case above)" \
  '[ -s "$ALLCALLS" ] && ! grep -Eq "^(stop|restart|kill|rm|start) " "$ALLCALLS"'

# ── C. ci.sh's wiring ────────────────────────────────────────────────────────
echo "C. ci.sh wiring"
CI="$ROOT/scripts/ci.sh"
BLOCK="$(sed -n '/^  # >>> pinned visual lane/,/^  # <<< pinned visual lane/p' "$CI")"
TAIL="$(sed -n '/^  e2e_ledger_outcome="ran:pass;/,/^  \[ "\$e2e_rc" = "0" \] || { ledger_append/p' "$CI")"
[ -n "$BLOCK" ] || { echo "test-pinned-visual-lane: the pinned visual lane block is gone from ci.sh" >&2; exit 1; }
grep -q 'exit "\$e2e_rc"' <<<"$TAIL" || { echo "test-pinned-visual-lane: the e2e result tail no longer exits on a red lane" >&2; exit 1; }
expect "both Playwright passes receive the lane's endpoint and hold-out list" \
  '[ "$(grep -c "OPENWOP_E2E_PINNED_WS=\"\$e2e_visual_ws\"" "$CI")" = 2 ] && [ "$(grep -c "OPENWOP_E2E_IGNORE=\"\$e2e_visual_ignore\"" "$CI")" = 2 ]'
runblock() { # PATH-dir env… → prints ws|ignore|blocked|outcome ; stdout+stderr of the block in $T/blk
  ( unset OPENWOP_E2E_PINNED_WS OPENWOP_CI_E2E_VISUAL; PATH="$1:$SYSPATH"; shift
    export OPENWOP_E2E_PINNED_START_TIMEOUT_S=2 "$@" OPENWOP_PINNED_PROBE="$T/probe" OPENWOP_GATE_PORT_DIR="$T/ports" OPENWOP_E2E_PINNED_POLL_S=1
    skip() { printf '↷ skipped %s\n' "$*"; }
    eval "$BLOCK" >"$T/blk" 2>&1
    printf '%s|%s|%s|%s\n' "$e2e_visual_ws" "$e2e_visual_ignore" "$e2e_visual_blocked" "$e2e_visual_outcome" ) >"$T/res"
}
runblock "$BIN" OPENWOP_CI_E2E_VISUAL=0
expect "OPENWOP_CI_E2E_VISUAL=0: the visual specs are held out and the log says SKIPPED" \
  '[ "$(field 2)" = "design-system.spec.ts,route-snapshots.spec.ts" ] && [ "$(field 4)" = skipped ] && grep -q "pinned visual lane: SKIPPED" "$T/blk"'
runblock "$NODEONLY" X=1
expect "lane down: the visual specs are held out, one line names the cause" \
  '[ "$(field 2)" = "design-system.spec.ts,route-snapshots.spec.ts" ] && field 3 | grep -q "Docker is not installed" && [ "$(field 4)" = NOT-RUNNING ] && [ "$(grep -c "pinned visual lane not running" "$T/blk")" = 1 ]'
runblock "$BIN" "STUB_PS=owci-pinned-pro48|$REF|127.0.0.1:3200->3000/tcp\n" STUB_PROBE=ok
expect "lane up: every spec runs, the visual ones against the found endpoint" \
  '[ "$(field 1)" = "ws://127.0.0.1:3200/" ] && [ -z "$(field 2)" ] && [ -z "$(field 3)" ]'

runtail() { # e2e_rc blocked → rc of the tail; output in $T/tail
  ( e2e_rc="$1"; e2e_serial_rc=0; e2e_visual_blocked="$2"; e2e_visual_outcome=x
    PINNED_LANE_START_HINT='start it: bash scripts/e2e-pinned-lane.sh'
    ledger_append() { echo "ledger: $2"; }
    eval "$TAIL"; echo "continued: $e2e_ledger_outcome" ) >"$T/tail" 2>&1
}
expect "a green e2e run with the lane down FAILS the gate" '! runtail 0 "Docker is not installed"'
expect "  … with exactly one line naming the cause and how to start it" \
  '[ "$(grep -c "pinned visual lane not running" "$T/tail")" = 1 ] && grep -q "^error: pinned visual lane not running: Docker is not installed; start it: bash scripts/e2e-pinned-lane.sh" "$T/tail" && grep -q "ledger: ran:fail;visual=NOT-RUNNING" "$T/tail"'
expect "a red e2e run with the lane down still names the lane once" '! runtail 1 "Docker is not installed" && [ "$(grep -c "pinned visual lane not running" "$T/tail")" = 1 ]'
expect "a green e2e run with the lane up continues" 'runtail 0 "" && grep -q "^continued: ran:pass;serial=pass;visual=x" "$T/tail"'

if [ "$fails" -gt 0 ]; then echo "test-pinned-visual-lane: $fails failure(s)" >&2; exit 1; fi
echo "✓ test-pinned-visual-lane: ratchet, lane finder and ci.sh wiring"
