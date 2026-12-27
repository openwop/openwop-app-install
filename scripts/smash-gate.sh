#!/usr/bin/env bash
# Full gate on a smashed default branch (see smash-merge.sh). Green lifts the
# repo's deploy hold (night-reports/smash-hold/<name>); red keeps it and reports.
# Usage: scripts/smash-gate.sh <name> <repo-dir>
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"; S="$CFG/night-reports/smash"
name="${1:?}"; dir="${2:?}"; wt="${dir%/}-smashgate"; LOG="$S/$name.gate.$(date -u +%H%M%S).log"; ln -sf "$LOG" "$S/$name.gate.log"
export PATH="$HOME/.nvm/versions/node/v22.13.1/bin:$PATH:/usr/sbin:/sbin" PYTHONDONTWRITEBYTECODE=1
say() { printf '%s %s: %s\n' "$(date -u +%H:%M:%SZ)" "$name" "$*" | tee -a "$S/$name.log"; }
inner=$(cat <<'INNER'
set -uo pipefail
dir="$1"; wt="$2"; name="$3"
git -C "$dir" fetch -q origin || exit 1
base=$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD | sed 's#^origin/##')
# Its own worktree: a smash build recreates <repo>-smash, and doing that under a
# running gate hung it (2026-11-30 20:40Z, casavoga).
[ -e "$wt/.git" ] || git -C "$dir" worktree add -q --detach "$wt" "origin/$base" || exit 1
git -C "$wt" checkout -q --detach "origin/$base" || exit 1
echo "GATING $(git -C "$wt" rev-parse HEAD)"
for ws in . backend/typescript frontend/react; do
  [ -f "$wt/$ws/package-lock.json" ] || continue
  if [ ! -f "$wt/$ws/node_modules/.package-lock.json" ] || [ "$wt/$ws/package-lock.json" -nt "$wt/$ws/node_modules/.package-lock.json" ]; then
    npm_cmd="npm"; [ "$ws" = backend/typescript ] && npm_cmd="npx -y npm@10.9.8"
    ( cd "$wt/$ws" && $npm_cmd ci --no-audit --no-fund ) || exit 1
  fi
done
# An adopter with its own distribution gate (<name>/scripts/ci.sh, e.g. casavoga/scripts/ci.sh)
# is gated with it: plain `npm run ci` builds the generic distribution, which refuses an
# adopter's tree in minutes, so its smash hold never lifted (casavoga, 2026-12-20..24).
gate=(npm run ci); [ -f "$wt/$name/scripts/ci.sh" ] && gate=(bash "$name/scripts/ci.sh")
echo "GATE ${gate[*]}"
cd "$wt" && env -u GOOGLE_API_KEY -u GOOGLE_APPLICATION_CREDENTIALS OPENWOP_CI_NO_WAIT=1 "${gate[@]}"
INNER
)
say "full gate queued in the heavy slot"
bash "$ROOT/scripts/heavy.sh" --max-wait 0 "smash-gate:$name" -- bash -c "$inner" _ "$dir" "$wt" "$name" > "$LOG" 2>&1
rc=$?
sha=$(sed -n 's/^GATING //p' "$LOG" | head -1)
tipnow=$(git -C "$dir" fetch -q origin 2>/dev/null; git -C "$dir" rev-parse "origin/$(git -C "$dir" rev-parse --abbrev-ref origin/HEAD | sed 's#^origin/##')")
if [ "$rc" -eq 0 ] && [ "${tipnow:0:9}" != "${sha:0:9}" ]; then
  say "GATE GREEN at ${sha:0:9}, but main moved to ${tipnow:0:9} — re-gating; the hold stays"
  exec bash "$0" "$name" "$dir"
fi
if [ "$rc" -eq 0 ]; then
  rm -f "$CFG/night-reports/smash-hold/$name"
  say "GATE GREEN at ${sha:0:9} — deploy hold lifted"
else
  say "GATE RED (exit $rc) at ${sha:0:9} — deploys stay held; read $LOG"
fi
exit "$rc"
