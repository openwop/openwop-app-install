#!/usr/bin/env bash
# Behaviour test for heartbeat step 2b (ADR 1210 D3): the heartbeat gates ONE
# smash-held repo per tick, never a hold a person wrote, and backs off after a red
# until the repo's main moves. Also checks that smash-gate.sh itself lifts the hold
# on green and keeps it on red (its `npm run ci` is a stub in a temp repo).
#
# Hermetic: temp git origins + clones, a temp OPENWOP_CFG_DIR, copies of the scripts
# under test in a temp ROOT with heavy.sh, the bus and smash-gate.sh stubbed. Nothing
# touches ~/.config/openwop, the heavy slot or the release bus.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/hb-smash-gate-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1${3:+ — $3}"; fi; }

# --- a fake ROOT: heartbeat.sh under test plus stubs for everything it calls ---
R="$TMP/root"; mkdir -p "$R/scripts/lib"
cp "$SRC/scripts/heartbeat.sh" "$R/scripts/"
for s in prune-logs bus-inbox bus-actions bus-reconcile bus-queue bus-report-issue deploy-queued; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$R/scripts/$s.sh"
done
printf '#!/usr/bin/env bash\nexit 0\n' > "$R/scripts/lib/smash-deploy-gate.sh"
# heavy.sh: --status reads $TMP/slot ("free" or a holder); otherwise logs and runs.
cat > "$R/scripts/heavy.sh" <<EOF
#!/usr/bin/env bash
[ "\${1:-}" = --status ] && { echo "holder: \$(cat "$TMP/slot")"; exit 0; }
echo "\$*" >> "$TMP/heavy.calls"
while [ "\$#" -gt 0 ] && [ "\$1" != -- ]; do shift; done; shift
exec "\$@"
EOF
# The bus: every note appended to $TMP/bus.
cat > "$R/scripts/lib/release-bus.mjs" <<EOF
import fs from 'node:fs';
fs.appendFileSync('$TMP/bus', process.argv.slice(2).join(' ') + '\n');
EOF
# stage-times-share.mjs: every call appended to $TMP/share.calls.
cat > "$R/scripts/stage-times-share.mjs" <<EOF
import fs from 'node:fs';
fs.appendFileSync('$TMP/share.calls', process.argv.slice(2).join(' ') + '\n');
EOF
# smash-gate.sh stub: records its call; exit code from $TMP/gate-rc; green lifts the
# hold the way the real one does (checked against the real script in part 2).
cat > "$R/scripts/smash-gate.sh" <<EOF
#!/usr/bin/env bash
CFG="\${OPENWOP_CFG_DIR:?}"
echo "\$1 \$2" >> "$TMP/gate.calls"
rc=\$(cat "$TMP/gate-rc" 2>/dev/null || echo 0)
mkdir -p "\$CFG/night-reports/smash"
echo "GATING \$(git -C "\$2" rev-parse origin/main)" > "\$CFG/night-reports/smash/\$1.gate.log"
[ "\$rc" -eq 0 ] && rm -f "\$CFG/night-reports/smash-hold/\$1"
exit "\$rc"
EOF
mkdir -p "$TMP/bin"
# gh: answers a PR listing from $TMP/gh-out (empty = no PRs to train).
printf '#!/usr/bin/env bash\ncat "%s/gh-out" 2>/dev/null\n' "$TMP" > "$TMP/bin/gh"; chmod +x "$TMP/bin/gh"
export PATH="$TMP/bin:$PATH"
export OPENWOP_GATE_NODE_BIN="$TMP/no-such-node"
export OPENWOP_RELEASE_SCHEDULE=always
unset OPENWOP_HEARTBEAT_SKIP OPENWOP_HEARTBEAT_SMASH_GATE
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

# --- repos: a bare origin, a pusher clone and the configured clone, per name ---
mkrepo() {  # mkrepo <name> [package.json body]
  git init -q --bare -b main "$TMP/$1.git"
  git clone -q "$TMP/$1.git" "$TMP/$1.work" 2>/dev/null
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" > "$TMP/$1.work/package.json"; git -C "$TMP/$1.work" add package.json; fi
  git -C "$TMP/$1.work" commit -q --allow-empty -m base && git -C "$TMP/$1.work" push -q origin HEAD:main
  git clone -q "$TMP/$1.git" "$TMP/$1"
  git -C "$TMP/$1" remote set-head origin main >/dev/null
}
push() { git -C "$TMP/$1.work" commit -q --allow-empty -m "$2" && git -C "$TMP/$1.work" push -q origin HEAD:main; }
for r in app other unlisted; do mkrepo "$r"; done

CFG="$TMP/cfg"; export OPENWOP_CFG_DIR="$CFG"
H="$CFG/night-reports/smash-hold"; mkdir -p "$H"
printf 'app=%s\nother=%s\n' "$TMP/app" "$TMP/other" > "$CFG/night-repos"

hb() { rm -f "$TMP/gate.calls"; bash "$R/scripts/heartbeat.sh" "$@" 2>&1; }
calls() { cat "$TMP/gate.calls" 2>/dev/null; }
smashnotes() { grep -c 'smash-gate:' "$TMP/bus" 2>/dev/null || true; }

echo "heartbeat step 2b: gate smash-held repos (ADR 1210 D3)"

# 1. Busy slot: a smash hold is NOT gated this tick.
echo free > "$TMP/slot"
printf 'smash 2026-11-30T20:40:12Z\n' > "$H/app"
echo test-busy > "$TMP/slot"
out=$(hb)
check "busy slot: gate not run" '[ -z "$(calls)" ]' "$out"
check "busy slot: hold kept" '[ -f "$H/app" ]'
echo free > "$TMP/slot"

# 2. Drain loop live, slot free: the smash hold IS gated. The drain owns trains, not
#    smash gates; it runs 24/7, so waiting for "no drain" never gated (2026-12-20..24).
mkdir -p "$CFG/night-reports/drain.lock"; echo $$ > "$CFG/night-reports/drain.lock/pid"
echo 1 > "$TMP/gate-rc"
out=$(hb)
check "drain loop live, slot free: gate runs" '[ "$(calls)" = "app $TMP/app" ]' "$out"
check "drain loop live: red gate keeps the hold" '[ -f "$H/app" ]'
rm -f "$TMP/gate-rc" "$CFG/night-reports/smash-gate-red.tsv"
rm -rf "$CFG/night-reports/drain.lock"

# 3. Dry run: says it would gate, runs nothing.
out=$(hb --dry-run)
check "dry run: gate not run" '[ -z "$(calls)" ]'
case "$out" in *"app: would gate the smashed main"*) ok "dry run: says it would gate";; *) bad "dry run: says it would gate — got: $out";; esac

# 4a. A manual hold alone, slot free: still never gated or cleared.
printf 'held by openwop-app-14 2026-12-01: handing app to another Mac\n' > "$H/app"
out=$(hb)
check "manual hold alone: gate not run" '[ -z "$(calls)" ]' "$(calls)"
check "manual hold alone: hold kept" 'grep -q "^held by openwop-app-14" "$H/app"'

# 4. Manual hold: never gated, never cleared, named as manual. Two smash holds:
#    only the OLDEST is gated, and only one per tick, through the heavy slot.
printf 'held by openwop-app-14 2026-12-01: handing app to another Mac\n' > "$H/app"
printf 'smash 2026-12-02T01:00:00Z\n' > "$H/other"
printf 'smash 2026-11-01T01:00:00Z\n' > "$H/unlisted"   # not in night-repos
echo 0 > "$TMP/gate-rc"
out=$(hb)
case "$out" in *"app: manual hold — not auto-gated"*) ok "manual hold: reported as manual";; *) bad "manual hold: reported as manual — got: $out";; esac
check "manual hold: gate not run for it" '! calls | grep -q "^app "' "$(calls)"
check "manual hold: content untouched" 'grep -q "^held by openwop-app-14" "$H/app"'
check "smash hold + free slot: gate runs" 'calls | grep -qx "other $TMP/other"' "$(calls)"
check "repo not in night-repos: never gated" '! calls | grep -q "^unlisted"'
check "gate ran through heavy.sh" 'grep -q "heartbeat:smash-gate:other" "$TMP/heavy.calls"'
check "green: hold lifted" '[ ! -e "$H/other" ]'
check "green: unlisted hold untouched" '[ -f "$H/unlisted" ]'
rm -f "$H/unlisted"

# 5. Oldest first, one per tick.
printf 'smash 2026-11-30T00:00:00Z\n' > "$H/app"
printf 'smash 2026-11-29T00:00:00Z\n' > "$H/other"
out=$(hb)
check "two smash holds: only the oldest gated" '[ "$(calls)" = "other $TMP/other" ]' "$(calls)"
check "two smash holds: the newer still held" '[ -f "$H/app" ]'

# 6. Red: hold kept, reported once, not retried at the same main sha.
echo 3 > "$TMP/gate-rc"
before=$(smashnotes)
out=$(hb)
check "red: gate ran" '[ "$(calls)" = "app $TMP/app" ]' "$(calls)"
check "red: hold kept" '[ -f "$H/app" ] && grep -q "^smash " "$H/app"'
check "red: reported on the bus once" '[ "$(smashnotes)" -eq $((before + 1)) ]' "notes: $(smashnotes)"
out=$(hb)
check "red, same main: not retried" '[ -z "$(calls)" ]' "$(calls)"
case "$out" in *"app: smash gate red at"*"not retried until main moves"*) ok "red, same main: says why";; *) bad "red, same main: says why — got: $out";; esac
check "red, same main: not reported again" '[ "$(smashnotes)" -eq $((before + 1)) ]' "notes: $(smashnotes)"

# 7. Main moves: retried; green lifts the hold and clears the red record.
push app "fix"
echo 0 > "$TMP/gate-rc"
out=$(hb)
check "main moved: retried" '[ "$(calls)" = "app $TMP/app" ]' "$(calls)"
check "main moved, green: hold lifted" '[ ! -e "$H/app" ]'
check "green: red record cleared" '! grep -q "^app	" "$CFG/night-reports/smash-gate-red.tsv"'

# 8. A train ran this tick: the gate waits (one heavy step per tick).
printf 'smash 2026-11-30T00:00:00Z\n' > "$H/app"
mkdir -p "$TMP/other/scripts"; printf '#!/usr/bin/env bash\nexit 0\n' > "$TMP/other/scripts/merge-train.sh"; chmod +x "$TMP/other/scripts/merge-train.sh"
echo 42 > "$TMP/gh-out"
out=$(hb)
check "train ran this tick: gate not run" '[ -z "$(calls)" ]' "$(calls)"
case "$out" in *"other: GREEN"*) ok "train ran this tick: the train did run";; *) bad "train ran this tick: the train did run — got: $out";; esac
rm -f "$TMP/gh-out" "$TMP/other/scripts/merge-train.sh"

# 9. Kill switch.
out=$(OPENWOP_HEARTBEAT_SMASH_GATE=off hb)
check "OPENWOP_HEARTBEAT_SMASH_GATE=off: not run" '[ -z "$(calls)" ]'
rm -f "$H/app"

# ADR 1253 P0: the heartbeat shares the stage timings, at most once an hour.
check "stage timings pushed by the heartbeat" '[ "$(grep -c "^push$" "$TMP/share.calls" 2>/dev/null)" = 1 ]' "calls: $(cat "$TMP/share.calls" 2>/dev/null | paste -sd, -)"
touch -t 202001010000 "$CFG/night-reports/.stage-times-pushed"; hb >/dev/null
check "stage timings pushed again once the hour has passed" '[ "$(grep -c "^push$" "$TMP/share.calls" 2>/dev/null)" = 2 ]'

# --- part 2: the real smash-gate.sh lifts the hold on green, keeps it on red ---
echo "smash-gate.sh: green lifts the hold, red keeps it"
R2="$TMP/root2"; mkdir -p "$R2/scripts"
cp "$SRC/scripts/smash-gate.sh" "$R2/scripts/"
cp "$R/scripts/heavy.sh" "$R2/scripts/"
mkrepo gated '{"scripts":{"ci":"exit ${FAKE_CI_RC:-0}"}}'
mkdir -p "$CFG/night-reports/smash"
printf 'smash 2026-11-30T00:00:00Z\n' > "$H/gated"
FAKE_CI_RC=1 bash "$R2/scripts/smash-gate.sh" gated "$TMP/gated" >/dev/null 2>&1; rc=$?
check "smash-gate red: non-zero exit" '[ "$rc" -ne 0 ]'
check "smash-gate red: hold kept" '[ -f "$H/gated" ]'
FAKE_CI_RC=0 bash "$R2/scripts/smash-gate.sh" gated "$TMP/gated" >/dev/null 2>&1; rc=$?
check "smash-gate green: exit 0" '[ "$rc" -eq 0 ]' "rc=$rc; $(tail -3 "$CFG/night-reports/smash/gated.gate.log" 2>/dev/null)"
check "smash-gate green: hold lifted" '[ ! -e "$H/gated" ]'
git -C "$TMP/gated" worktree remove --force "$TMP/gated-smashgate" >/dev/null 2>&1

# An adopter with its own distribution gate (<name>/scripts/ci.sh, as casavoga/scripts/ci.sh):
# smash-gate.sh runs THAT, not `npm run ci`, which builds the generic distribution and
# refused CasaVoga's tree in minutes every time (2026-12-20..24: no GATE GREEN for 4 days).
mkrepo cvlike '{"scripts":{"ci":"exit 1"}}'
mkdir -p "$TMP/cvlike.work/cvlike/scripts"
printf '#!/usr/bin/env bash\nexit ${FAKE_ADOPTER_CI_RC:-0}\n' > "$TMP/cvlike.work/cvlike/scripts/ci.sh"
git -C "$TMP/cvlike.work" add cvlike/scripts/ci.sh && git -C "$TMP/cvlike.work" commit -q -m adopter-gate && git -C "$TMP/cvlike.work" push -q origin HEAD:main
git -C "$TMP/cvlike" fetch -q origin
printf 'smash 2026-11-30T00:00:00Z\n' > "$H/cvlike"
FAKE_ADOPTER_CI_RC=1 bash "$R2/scripts/smash-gate.sh" cvlike "$TMP/cvlike" >/dev/null 2>&1; rc=$?
check "adopter gate red: non-zero exit, hold kept" '[ "$rc" -ne 0 ] && [ -f "$H/cvlike" ]'
FAKE_ADOPTER_CI_RC=0 bash "$R2/scripts/smash-gate.sh" cvlike "$TMP/cvlike" >/dev/null 2>&1; rc=$?
check "adopter gate green: runs <name>/scripts/ci.sh (not npm run ci), hold lifted" '[ "$rc" -eq 0 ] && [ ! -e "$H/cvlike" ]' "rc=$rc; $(tail -3 "$CFG/night-reports/smash/cvlike.gate.log" 2>/dev/null)"
git -C "$TMP/cvlike" worktree remove --force "$TMP/cvlike-smashgate" >/dev/null 2>&1

echo "  $pass passed, $fail failed"
[ "$fail" -eq 0 ]
