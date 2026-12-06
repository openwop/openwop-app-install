#!/usr/bin/env bash
# Does the smash-merge rule still hold this repo's deploy?
#
#   scripts/lib/smash-deploy-gate.sh <name> <git-dir> <tip>
#   exit 0: the smash rule does not hold <tip> (other guards still apply)
#   exit 1: held; the reason is printed on stdout
#
# WHY. A smash merge (user decision 2026-11-30, option A) lands PRs on quick checks
# only, so the repo's deploys wait for a full gate on the smashed main
# (smash-gate.sh logs "GATE GREEN at <sha>"). heartbeat.sh and deploy-queued.sh
# used to require tip == that sha FOREVER. After the smash is gated, every later
# commit lands through merge-train.sh (which merges only the tree it gated), so
# the tip never equals the old smash sha again and the deploy was held
# indefinitely (measured 2026-12-02: "tip 4f75df5 is not the gated 7ed4fa9dd",
# with the only smash merge, 0cd001352, an ancestor of 7ed4fa9dd).
#
# The rule now: hold only while a smash merge on main is NOT covered by a green
# gate. smash-merge.sh records each pass's resulting main in <name>.main and marks
# a pass in flight with <name>.merging. Held when:
#   - <name>.merging exists (PRs are landing on quick checks right now, or a
#     merge pass died part way: either way ungated commits may be on main);
#   - the last green-gated sha is unknown or is not an ancestor of <tip>;
#   - <name>.main is not an ancestor of the last green-gated sha (a smash pass
#     landed after the last green gate);
#   - legacy (no <name>.main): the log shows smash activity (a quick-green build
#     or a completed merge) AFTER the last GATE GREEN line.
# No smash log, or a log with no GATE GREEN line: this rule does not apply
# (unchanged; the smash-hold/<name> marker covers a smash not yet gated).
set -uo pipefail
name="${1:?name}"; gd="${2:?git dir}"; tip="${3:?tip}"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
S="$CFG/night-reports/smash"
log="$S/$name.log"

[ -f "$log" ] && grep -q 'GATE GREEN at' "$log" || exit 0

if [ -e "$S/$name.merging" ]; then
  echo "a smash merge pass is in flight (or died part way) — main may hold ungated smash merges"; exit 1
fi

gated=$(sed -n 's/.*GATE GREEN at \([0-9a-f]*\).*/\1/p' "$log" | tail -1)
gfull=$(git -C "$gd" rev-parse -q --verify "${gated:-none}^{commit}" 2>/dev/null) \
  || { echo "the gated ${gated:-?} is not a known commit"; exit 1; }
tfull=$(git -C "$gd" rev-parse -q --verify "$tip^{commit}" 2>/dev/null) \
  || { echo "tip $tip is not a known commit"; exit 1; }
git -C "$gd" merge-base --is-ancestor "$gfull" "$tfull" \
  || { echo "tip ${tip:0:9} does not contain the gated ${gated:0:9}"; exit 1; }

if [ -f "$S/$name.main" ]; then
  smain=$(head -1 "$S/$name.main" | tr -d '[:space:]')
  sfull=$(git -C "$gd" rev-parse -q --verify "${smain:-none}^{commit}" 2>/dev/null) \
    || { echo "the smash-merged main ${smain:-?} is not a known commit"; exit 1; }
  git -C "$gd" merge-base --is-ancestor "$sfull" "$gfull" \
    || { echo "smash merge ${smain:0:9} landed after the last green gate ${gated:0:9}"; exit 1; }
  exit 0
fi

# Legacy log, no <name>.main: content, not mtime. The log's mtime moves with any
# line ("full gate queued" included), so an mtime rule would hold a fully gated
# smash; a line saying a smash pass built or merged after the last GATE GREEN is
# the actual evidence of an ungated smash.
last=$(grep -n 'GATE GREEN at' "$log" | tail -1 | cut -d: -f1)
if tail -n "+$((last + 1))" "$log" | grep -qE 'QUICK GREEN|merged; main tree'; then
  echo "smash activity after the last green gate ${gated:0:9} (legacy log, no .main record)"; exit 1
fi
exit 0
