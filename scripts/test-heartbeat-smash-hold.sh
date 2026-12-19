#!/usr/bin/env bash
# Behaviour test for the smash-merge deploy hold (scripts/lib/smash-deploy-gate.sh,
# read by heartbeat.sh and deploy-queued.sh).
#
# The bug this pins (measured 2026-12-02): the hold compared the tip with the LAST
# "GATE GREEN at <sha>" forever, so once trains landed commits on top of a fully
# gated smash, the tip never equalled that sha and the deploy was held for good.
# The rule now: hold only while a smash-merged commit is not covered by a green gate.
#
# Hermetic: a temp git origin + clone, a temp OPENWOP_CFG_DIR, copies of the scripts
# under test in a temp ROOT with every bus/slot/log helper stubbed, and a stub curl
# answering the live commit. Nothing touches ~/.config/openwop or the release bus.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/hb-smash-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }

# --- a fake ROOT: the scripts under test plus stubs for everything they call ---
R="$TMP/root"; mkdir -p "$R/scripts/lib"
cp "$SRC/scripts/heartbeat.sh" "$SRC/scripts/deploy-queued.sh" "$R/scripts/"
cp "$SRC/scripts/lib/smash-deploy-gate.sh" "$R/scripts/lib/"
for s in prune-logs bus-inbox bus-actions bus-reconcile bus-queue bus-report-issue; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$R/scripts/$s.sh"
done
# heavy.sh: --status says busy (no trains this tick); otherwise run the command.
cat > "$R/scripts/heavy.sh" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = --status ] && { echo "holder: test-busy"; exit 0; }
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift
exec "$@"
EOF
printf 'process.exit(0)\n' > "$R/scripts/lib/release-bus.mjs"

# --- stub curl: answers the live commit from $TMP/live ---
mkdir -p "$TMP/bin"
cat > "$TMP/bin/curl" <<EOF
#!/usr/bin/env bash
printf '{"status":"ready","build":{"commit":"%s"}}' "\$(cat "$TMP/live")"
EOF
chmod +x "$TMP/bin/curl"
export PATH="$TMP/bin:$PATH"
export OPENWOP_GATE_NODE_BIN="$TMP/no-such-node"
# Deliberately a retired setting: the heartbeat must ignore it and still act (24/7).
export OPENWOP_RELEASE_SCHEDULE=night
unset OPENWOP_HEARTBEAT_SKIP

# --- a repo: origin (bare), the working clone, and its -deploy clone ---
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare -b main "$TMP/origin.git"
W="$TMP/work"; git clone -q "$TMP/origin.git" "$W" 2>/dev/null
commit() { git -C "$W" commit -q --allow-empty -m "$1" && git -C "$W" push -q origin HEAD:main && git -C "$W" rev-parse HEAD; }
DIR="$TMP/app"
C0=$(commit base)
git clone -q "$TMP/origin.git" "$DIR"
git clone -q "$TMP/origin.git" "$DIR-deploy"
for d in "$DIR" "$DIR-deploy"; do git -C "$d" remote set-head origin main >/dev/null; done
mkdir -p "$DIR/scripts" "$DIR-deploy/scripts"
printf 'BASE=https://example.test\n' > "$DIR/scripts/deploy.env"
# The deploy itself is a stub that records what it shipped.
printf '#!/usr/bin/env bash\ngit rev-parse --short=7 HEAD > "%s"\n' "$TMP/shipped" > "$DIR-deploy/scripts/deploy.sh"
echo "$C0" | cut -c1-7 > "$TMP/live"

CFG="$TMP/cfg"; export OPENWOP_CFG_DIR="$CFG"
mkdir -p "$CFG/approvals" "$CFG/night-reports/smash"
printf 'app=%s\n' "$DIR" > "$CFG/night-repos"
touch "$CFG/approvals/app"
S="$CFG/night-reports/smash"

hb() { bash "$R/scripts/heartbeat.sh" --dry-run --repo app 2>&1; }
dq() { rm -f "$TMP/shipped"; bash "$R/scripts/deploy-queued.sh" app "$DIR" >/dev/null 2>&1; cat "$TMP/shipped" 2>/dev/null; }
short() { echo "$1" | cut -c1-7; }

echo "heartbeat smash hold: held only while a smash merge is ungated"

# 1. No smash log at all: unchanged behaviour, a new tip is owed.
C1=$(commit "train merge")
out=$(hb)
case "$out" in *"deploy owed"*"$(short "$C1")"*) ok "no smash log: deploy owed (unchanged)";; *) bad "no smash log: deploy owed — got: $out";; esac
[ "$(dq)" = "$(short "$C1")" ] && ok "no smash log: deploy-queued ships the tip" || bad "no smash log: deploy-queued ships the tip"
echo "$C1" | cut -c1-7 > "$TMP/live"

# 2. A smash pass lands, then its gate goes green at a later main.
SM=$(commit "smash: #1")
echo "$SM" > "$S/app.main"
G=$(commit "smash regen")
printf '00:00:00Z app: 1 merged; main tree EQUALS the checked tree\n01:00:00Z app: GATE GREEN at %s — deploy hold lifted\n' "${G:0:9}" > "$S/app.log"
out=$(hb)
case "$out" in *"deploy owed"*"$(short "$G")"*) ok "tip == gated: deploy owed";; *) bad "tip == gated: deploy owed — got: $out";; esac

# 3. THE BUG: trains merge on top of the gated smash. The tip is no longer the
#    gated sha, and it must still be deployable.
T=$(commit "train merge after the smash gate")
out=$(hb)
case "$out" in *"deploy owed"*"$(short "$T")"*) ok "smash gated, trains on top: deploy owed";; *) bad "smash gated, trains on top: deploy owed — got: $out";; esac
[ "$(dq)" = "$(short "$T")" ] && ok "smash gated, trains on top: deploy-queued ships the tip" || bad "smash gated, trains on top: deploy-queued ships the tip"

# 4. A second smash pass lands AFTER the last green gate: held, in both scripts.
SM2=$(commit "smash: #2")
echo "$SM2" > "$S/app.main"
out=$(hb)
case "$out" in *"deploy held"*"landed after the last green gate"*) ok "ungated smash after the last green: held";; *) bad "ungated smash after the last green: held — got: $out";; esac
case "$out" in *"deploy owed"*) bad "ungated smash: no deploy queued";; *) ok "ungated smash: no deploy queued";; esac
[ -z "$(dq)" ] && ok "ungated smash: deploy-queued ships nothing" || bad "ungated smash: deploy-queued ships nothing"

# 5. Its gate goes green: released again, and later trains stay deployable.
G2=$(commit "train while gating")
printf '02:00:00Z app: GATE GREEN at %s — deploy hold lifted\n' "${G2:0:9}" >> "$S/app.log"
T2=$(commit "train merge after the second gate")
out=$(hb)
case "$out" in *"deploy owed"*"$(short "$T2")"*) ok "second smash gated: deploy owed";; *) bad "second smash gated: deploy owed — got: $out";; esac

# 6. A merge pass in flight (or one that died part way): held.
date > "$S/app.merging"
out=$(hb)
case "$out" in *"deploy held"*"in flight"*) ok "smash merge in flight: held";; *) bad "smash merge in flight: held — got: $out";; esac
[ -z "$(dq)" ] && ok "smash merge in flight: deploy-queued ships nothing" || bad "smash merge in flight: deploy-queued ships nothing"
rm -f "$S/app.merging"

# 7. The gated sha is not on the tip's history (a rewritten main, a bad log): held.
printf '03:00:00Z app: GATE GREEN at deadbeef0 — deploy hold lifted\n' >> "$S/app.log"
out=$(hb)
case "$out" in *"deploy held"*"not a known commit"*) ok "unknown gated sha: held";; *) bad "unknown gated sha: held — got: $out";; esac
printf '04:00:00Z app: GATE GREEN at %s — deploy hold lifted\n' "${G2:0:9}" >> "$S/app.log"

# 8. Legacy log (no .main record): fine when nothing smash-like follows the green...
rm -f "$S/app.main"
out=$(hb)
case "$out" in *"deploy owed"*"$(short "$T2")"*) ok "legacy log, nothing after green: deploy owed";; *) bad "legacy log, nothing after green: deploy owed — got: $out";; esac
#    ...and held when a smash pass built or merged after it.
printf '05:00:00Z app: QUICK GREEN — ready to merge\n' >> "$S/app.log"
out=$(hb)
case "$out" in *"deploy held"*"legacy log"*) ok "legacy log, smash after green: held";; *) bad "legacy log, smash after green: held — got: $out";; esac

# 9. The smash-hold marker still holds regardless (unchanged guard).
echo "$G2" > "$S/app.main"; printf '06:00:00Z app: GATE GREEN at %s\n' "${T2:0:9}" >> "$S/app.log"
mkdir -p "$CFG/night-reports/smash-hold"; touch "$CFG/night-reports/smash-hold/app"
out=$(hb)
case "$out" in *"smashed main not yet gated"*) ok "smash-hold marker: held (unchanged)";; *) bad "smash-hold marker: held — got: $out";; esac
rm -f "$CFG/night-reports/smash-hold/app"

# 10. No approval file: never deploys, whatever the smash state (unchanged guard).
rm -f "$CFG/approvals/app"
out=$(hb)
case "$out" in *"deploy owed"*) bad "no approval file: no deploy";; *) ok "no approval file: no deploy";; esac

echo "  $pass passed, $fail failed"
[ "$fail" -eq 0 ]
