#!/usr/bin/env bash
# The gate-tooling self-test lane: does THIS gate run the gate's own self-tests? (ADR 1230 D3)
#
# WHY. About 90 s of every product gate ran the pipeline's own tooling self-tests
# (heavy slot, preflight, node pin, drain, merge-train, Tracegate, release bus, deploy
# gates …), and under load they reddened trains whose product lanes were green
# (2026-12-03: casavoga train 4 and openwop-app train v41 went red only on
# test-preflight-suite.sh; a kicktodo main-health check hung 1 h 50 m inside
# test-heavy). A PR that touches no tooling cannot break the tooling, so its gate
# need not re-prove it. Industry practice is the same split: a scoped pre-merge run
# backed by a scheduled full one.
#
# The rule, sourced by scripts/ci.sh:
#   RUN  when a tooling path changed against the merge base with origin/main
#        (committed, staged, unstaged or untracked) — the tests stay REQUIRED there;
#   RUN  when no complete green run of the lane is recorded in this clone for
#        OPENWOP_CI_SELFTESTS_MAX_HOURS (default 24): the daily backstop, so drift
#        from a path this list missed is caught within a day (full gates only);
#   RUN  when the change cannot be computed (no git, no origin/main): fail-safe;
#   SKIP otherwise, and say why in the gate log.
# OPENWOP_CI_SELFTESTS=always (or 1) restores the old every-gate behaviour. There is
# deliberately no value that skips them when tooling changed.
#
# selftests_decide <root> <quick 0|1> — sets SELFTESTS_RUN (1|0) and SELFTESTS_WHY.
# selftests_record <root>             — after the lane joined green in a full gate.

SELFTESTS_PATH_RE='^(scripts/|\.nvmrc$|package\.json$|package-lock\.json$|\.claude/skills/qualify-live/|backend/typescript/test/fixtures/certification-bundle-|firebase\.json$)'

selftests_ledger() { # the record, shared by every worktree of this clone
  local common
  common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  echo "$common/ci-selftests.tsv"
}

# Called from ci.sh under `set -euo pipefail`, so every command here that can
# legitimately "fail" (a grep with no match, awk on a missing ledger, a false test)
# is guarded: an unguarded one ended every product-only gate silently
# (review-lane BLOCK on #6608 at 6e720df0e1). test-selftests-lane.sh calls this
# under the same options.
selftests_decide() {
  local root="$1" quick="${2:-0}" want base mb changed hit nhit ledger last age max more=""
  want="$(printf '%s' "${OPENWOP_CI_SELFTESTS:-auto}" | tr '[:upper:]' '[:lower:]')"
  SELFTESTS_RUN=1
  case "$want" in
    always|1|on) SELFTESTS_WHY="OPENWOP_CI_SELFTESTS=$want (every gate)"; return 0 ;;
    auto|'') ;;
    *) SELFTESTS_WHY="OPENWOP_CI_SELFTESTS=$want is not auto|always — running them (fail-safe)"; return 0 ;;
  esac
  base="${OPENWOP_CI_BASE_REF:-origin/main}"
  if ! mb="$(git -C "$root" merge-base HEAD "$base" 2>/dev/null)" || [ -z "$mb" ]; then
    SELFTESTS_WHY="cannot compute the change against $base — running them (fail-safe)"; return 0
  fi
  # --no-renames: a file MOVED out of scripts/ must count as a scripts/ change (its
  # old path), which rename detection would report only under the new path.
  if ! changed="$( { git -C "$root" diff --no-renames --name-only "$mb" -- && git -C "$root" ls-files --others --exclude-standard; } 2>/dev/null)"; then
    SELFTESTS_WHY="cannot list the changed files — running them (fail-safe)"; return 0
  fi
  hit="$(printf '%s\n' "$changed" | grep -E "$SELFTESTS_PATH_RE" | sort -u || true)"
  if [ -n "$hit" ]; then
    nhit="$(printf '%s\n' "$hit" | wc -l | tr -d ' ')"
    if [ "$nhit" -gt 3 ]; then more=" …"; fi
    SELFTESTS_WHY="gate tooling changed against ${mb:0:9}: $(printf '%s\n' "$hit" | head -3 | paste -sd ' ' - || true)$more"
    return 0
  fi
  if [ "$quick" != 1 ]; then
    max="${OPENWOP_CI_SELFTESTS_MAX_HOURS:-24}"
    ledger="$(selftests_ledger "$root")" || { SELFTESTS_WHY="no git common dir — running them (fail-safe)"; return 0; }
    last=0
    if [ -f "$ledger" ]; then
      last="$(awk -F'\t' 'NR>1 && $1 ~ /^[0-9]+$/ {l=$1} END {print l+0}' "$ledger" 2>/dev/null || echo 0)"
    fi
    case "$last" in ''|*[!0-9]*) last=0 ;; esac
    age=$(( $(date +%s) - last ))
    if [ "$last" -eq 0 ]; then
      SELFTESTS_WHY="daily backstop: no complete green run recorded (≥ ${max}h)"; return 0
    fi
    if [ "$age" -ge $(( max * 3600 )) ]; then
      SELFTESTS_WHY="daily backstop: last complete green run $(( age / 3600 ))h ago (≥ ${max}h)"; return 0
    fi
    SELFTESTS_WHY="no gate tooling changed against ${mb:0:9}; last complete green run $(( age / 3600 ))h ago (< ${max}h)"
  else
    SELFTESTS_WHY="no gate tooling changed against ${mb:0:9} (quick mode: no daily backstop)"
  fi
  SELFTESTS_RUN=0
  return 0
}

selftests_record() {
  local ledger head
  ledger="$(selftests_ledger "$1")" || return 0
  head="$(git -C "$1" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
  if [ ! -f "$ledger" ]; then printf 'epoch\tat\thead\n' > "$ledger" || return 0; fi
  printf '%s\t%s\t%s\n' "$(date +%s)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$head" >> "$ledger" || true
  return 0
}
