# shellcheck shell=bash
# The SPA shell probe of scripts/verify-deploy.sh (H91, ADR 1224 D3 / P2).
# Sourced, not run. Tested by scripts/test-verify-deploy-shell.sh.
#
# spa_shell_probe BASE
#   Fetches `/` with a browser user-agent, takes its assets/index-*.js reference
#   and asserts that the bundle is served as JavaScript. Returns 0 once it has
#   SPA_SHELL_GOOD_STREAK good answers in a row (default 6), SPA_SHELL_INTERVAL_S
#   apart (default 5), or as many as fit in the budget when fewer do. Returns 1
#   if that has not happened within SPA_SHELL_BUDGET_S (default 90).
#
#   WHY A STREAK, NOT THE FIRST GOOD ANSWER (ADR 1224 D3). Each Cloud Run
#   instance caches its own shell. Stopping at the first good answer passes when
#   ONE instance has refreshed and another is still serving a shell that names a
#   pruned bundle. Six good answers 5 s apart (30 s) make it unlikely that a
#   stale instance went unsampled. The time of the last bad answer is what ADR
#   1224's bar reads (≤ 20 s on three deploys closes CON-7).
#
# Sets, for the caller:
#   SPA_SHELL_NEED    the good answers in a row this run asked for
#   SPA_SHELL_WAITED  seconds from the first request to the verdict
#   SPA_SHELL_LAST_BAD  seconds from the first request to the last bad answer,
#                       or "" when every answer was good
#   SPA_SHELL_WHY     the reason of the last bad answer, or ""
spa_shell_probe() {
  local base="$1"
  local need="${SPA_SHELL_GOOD_STREAK:-6}" every="${SPA_SHELL_INTERVAL_S:-5}" budget="${SPA_SHELL_BUDGET_S:-90}"
  # A BROWSER user-agent. A bare curl reads the UA-branched bot prerender, which
  # is cached separately for an hour, so it would probe a different document
  # than the one a visitor gets and pass while `/` is down.
  local ua='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
  local start now body asset ct streak=0
  # An interval below 1 s (SPA_SHELL_INTERVAL_S=0) would divide by zero below
  # and turn the probe into a busy loop: clamp it to 1 s.
  [ "$every" -ge 1 ] 2>/dev/null || every=1
  # A budget too short for the full streak asks for as many answers as fit in
  # it: SHELL_CONVERGE_S=0 (the gate tests' stubs) is one look, as before.
  local fit=$(( budget / every + 1 ))
  [ "$fit" -lt "$need" ] && need=$fit
  SPA_SHELL_NEED=$need
  start=$(date +%s)
  SPA_SHELL_WAITED=0; SPA_SHELL_LAST_BAD=""; SPA_SHELL_WHY=""
  while :; do
    local why=""
    body=$(curl -fsS -A "$ua" --connect-timeout 5 --max-time 15 "$base/?cb=$(date +%s%N)" 2>/dev/null)
    asset=$(grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' <<<"$body" | head -1)
    if [ -z "$asset" ]; then
      # NOT a skip. A shell with no bundle reference is a broken shell; "I could
      # not find what I came to check" is not "no problem" (H90).
      why="\`/\` returned no assets/index-*.js reference at all"
    else
      ct=$(curl -sS -o /dev/null -A "$ua" --connect-timeout 5 --max-time 15 \
             -w '%{content_type}' "$base/$asset" 2>/dev/null)
      case "$ct" in
        *javascript*|*ecmascript*) ;;
        *) why="$asset served as '${ct:-<none>}' — the SPA rewrite answered, so the bundle is GONE" ;;
      esac
    fi
    now=$(date +%s); SPA_SHELL_WAITED=$((now - start))
    if [ -z "$why" ]; then
      streak=$((streak + 1))
      [ "$streak" -ge "$need" ] && return 0
    else
      streak=0; SPA_SHELL_WHY="$why"; SPA_SHELL_LAST_BAD=$SPA_SHELL_WAITED
    fi
    if [ "$SPA_SHELL_WAITED" -ge "$budget" ]; then
      [ -n "$SPA_SHELL_WHY" ] || SPA_SHELL_WHY="only $streak good answer(s) in a row by ${budget}s; $need are needed"
      return 1
    fi
    sleep "$every"
  done
}
