# shellcheck shell=bash
# ADR 1253 D1 — a LOG of which exact gates went green, to measure how often an
# identical gate is asked for again. It skips nothing (see "no enforce" below).
#
# A gate that ran everything and exited 0 on a clean checkout appends one row.
# A later gate with the same key, on this machine, within a day, is logged as a
# repeat, and then runs like any other.
#
# Sourced by scripts/ci.sh. Three functions:
#   gate_verdict_init <root> <mode> [args…]   compute the key (empty = not eligible)
#   gate_verdict_lookup                       print the time this key last went green; rc 0 if it did
#   gate_verdict_record <rc>                  after a gate that RAN: log the green verdict
#
# OPENWOP_GATE_REUSE = off | shadow (default). There is NO enforce mode.
#   shadow   the gate runs as always; ci.sh logs that the same proof was asked
#            for twice. This file SKIPS NOTHING and cannot be made to.
#   Why no enforce (three review rounds on #7035, each finding another input
#   outside the key): a whole gate reads state no tree, commit or setting
#   names. Known and NOT in the key: the quarantine ledger and the Tracegate
#   ledger and lane mode in the git common dir; the sibling ../openwop checkout
#   (or OPENWOP_CORPUS_DIR); whether Playwright's Chromium is installed; the
#   commit a base-ref override NAMES (the name is keyed, its target is not);
#   gitignored files (.env*, node_modules). Reuse belongs to STAGES whose
#   inputs can be declared and traced (ADR 1253 D1), not to the gate as a whole.
#   This log answers one question for that work: how often is an identical
#   gate asked for again?
# OPENWOP_GATE_REUSE_MAX_H   how old a green verdict may be (default 24: the
#   date-bomb sweep and Tracegate's forced full lane are both daily).
#
# What makes a gate INELIGIBLE (no key, so neither looked up nor recorded):
#   - anything uncommitted or untracked: the tree hash would not describe it;
#   - git or node cannot be read.
# What is IN the key, so a difference is a miss, never a reuse:
#   - HEAD's tree AND HEAD's commit. The tree alone is not enough: a steward test
#     reads commit subjects with `git log`, so the same tree under another
#     history is another proof;
#   - the commits origin/main and local main point at: the quick gate picks its
#     e2e specs from the diff against origin/main (scripts/e2e-touched.sh), and
#     two checks fall back to local main;
#   - every v* tag and the commit it points at: a steward test compares tagged
#     release entries with the copy on disk and skips a tag that is not fetched;
#   - the gate's mode and arguments (quick / full / whatever it was passed);
#   - `node --version`, OS and CPU;
#   - NODE_OPTIONS, and WHICH *_API_KEY variables are set (names, never values:
#     a key in the environment switches live lanes on);
#   - every OPENWOP_*, TRACEGATE_* and VITEST_* setting, TZ and CI, except the
#     short list in GV_NOT_IN_KEY below. A gate run with a lane switched off must
#     never stand in for one run with it on, and a setting this file has never
#     heard of counts as one that matters.
# What is NOT in the key, and why that is safe: node_modules. The lockfiles are
# in the tree, and the gate's own stale-install guard runs before anything else
# is trusted; a verdict is only recorded by a gate that passed it.
#
# A verdict is per machine (the git common dir). It is never synced.
# Every failure here means "no verdict": the gate runs.
GV_KEY=""; GV_TREE=""; GV_FILE=""; GV_MODE=""
gate_verdict_mode() { case "${OPENWOP_GATE_REUSE:-shadow}" in off) printf off ;; *) printf shadow ;; esac; }
_gv_clean_tree() { # _gv_clean_tree <root> — HEAD's tree hash, only when nothing is uncommitted or untracked
  local root="$1" st tree
  st="$(GIT_OPTIONAL_LOCKS=0 git -C "$root" status --porcelain 2>/dev/null)" || return 1
  [ -z "$st" ] || return 1
  tree="$(git -C "$root" rev-parse --verify -q 'HEAD^{tree}' 2>/dev/null)" || return 1
  case "$tree" in ''|*[!0-9a-f]*) return 1 ;; esac
  printf '%s' "$tree"
}
# Every OPENWOP_*, TRACEGATE_* and VITEST_* variable, plus TZ and CI, is in the key
# UNLESS it is listed here. So a setting nobody thought about is a miss, never a
# reuse. Listed: what only says how long to wait, who is asking, or which pass of
# the gate's own exec chain this is (ci.sh → heavy.sh → preflight-suite.sh → ci.sh
# must compute ONE key, or the lookup before the queue could never hit).
GV_NOT_IN_KEY='OPENWOP_CI_WAIT_[A-Z_]*|OPENWOP_CI_NO_WAIT|OPENWOP_CI_EXEC_TARGET|OPENWOP_CI_PREFLIGHT_DONE|OPENWOP_CI_HEAVY_DONE|OPENWOP_VITEST_NO_WAIT|OPENWOP_HEAVY_HELD|OPENWOP_HEAVY_PHASE_FILE|OPENWOP_BROKER_OBSERVED|OPENWOP_PREFLIGHT_CLAIMANT_PID|OPENWOP_GATE_REUSE|OPENWOP_GATE_REUSE_MAX_H|OPENWOP_TRAIN_EXPECT_HEADS|OPENWOP_RELEASE_BUS_PARENT|TRACEGATE_TRAIN_ID|TRACEGATE_TRAIN_PRS|TRACEGATE_TRAIN'
_gv_settings() { # the settings that may change WHAT is proven, sorted; whole values, multi-line ones included
  GV_NOT_IN_KEY="$GV_NOT_IN_KEY" node -e '
    const deny = new RegExp("^(" + process.env.GV_NOT_IN_KEY + ")$");
    const out = [];
    for (const k of Object.keys(process.env).sort()) {
      if (k === "GV_NOT_IN_KEY") continue;
      if (/_API_KEY$/.test(k)) { out.push(["set", k]); continue; }
      if (!/^(OPENWOP_|TRACEGATE_|VITEST_)/.test(k) && !["TZ", "CI", "NODE_OPTIONS"].includes(k)) continue;
      if (deny.test(k)) continue;
      out.push([k, process.env[k]]);
    }
    process.stdout.write(JSON.stringify(out));'
}
_gv_key() { # _gv_key <root> <mode> [args…] — prints "<key> <tree>" from the git state NOW and GV_SETTINGS; rc 1 = not eligible
  local root="$1" mode="$2" node tree head refs settings="$GV_SETTINGS" key; shift 2
  tree="$(_gv_clean_tree "$root")" || return 1
  node="$(node --version 2>/dev/null)" || return 1
  [ -n "$node" ] || return 1
  head="$(git -C "$root" rev-parse --verify -q 'HEAD^{commit}' 2>/dev/null)" || return 1
  refs="$(git -C "$root" for-each-ref --format='%(refname) %(objectname) %(*objectname)' refs/remotes/origin/main refs/heads/main 'refs/tags/v*' 2>/dev/null)" || return 1
  [ -n "$settings" ] || return 1                # no settings read = no key, never a key without them
  key="$( { printf 'v3\n%s\n%s\n%s\n%s\n%s\n' "$tree" "$head" "$mode" "$node" "$(uname -sm 2>/dev/null)"; printf 'arg:%s\n' "$@"; printf '%s\n%s\n' "$refs" "$settings"; } | git hash-object --stdin 2>/dev/null )" || return 1
  case "$key" in ''|*[!0-9a-f]*) return 1 ;; esac
  printf '%s %s' "$key" "$tree"
}
GV_ARGS=(); GV_SETTINGS=""
gate_verdict_init() { # gate_verdict_init <root> <mode> [args…]
  local root="$1" mode="$2" common kt; shift 2
  GV_KEY=""; GV_TREE=""; GV_FILE=""; GV_MODE="$mode"; GV_ARGS=("$@"); GV_SETTINGS=""
  [ "$(gate_verdict_mode)" != off ] || return 0
  common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
  [ -n "$common" ] && [ -d "$common" ] || return 0
  # The settings are read ONCE, here: what the gate was asked with. ci.sh exports
  # more OPENWOP_* of its own as it runs (the vitest pool, the quarantine start
  # head), and those must not make the record's key differ from this one.
  GV_SETTINGS="$(_gv_settings)" || { GV_SETTINGS=""; return 0; }
  kt="$(_gv_key "$root" "$mode" "$@")" || return 0
  GV_KEY="${kt%% *}"; GV_TREE="${kt##* }"
  GV_FILE="$common/gate-verdicts-$(hostname -s 2>/dev/null || echo host).tsv"
  return 0
}
gate_verdict_lookup() { # prints the newest green time for this key within the age limit; rc 0 if there is one
  [ -n "$GV_KEY" ] && [ -r "$GV_FILE" ] || return 1
  local max="${OPENWOP_GATE_REUSE_MAX_H:-24}" cutoff at
  case "$max" in ''|*[!0-9]*) max=24 ;; esac
  cutoff="$(date -u -v-"${max}"H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "${max} hours ago" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || return 1
  [ -n "$cutoff" ] || return 1
  at="$(awk -F'\t' -v k="$GV_KEY" -v c="$cutoff" '$2==k && $1>=c {t=$1} END {if (t) print t}' "$GV_FILE" 2>/dev/null)"
  [ -n "$at" ] || return 1
  printf '%s' "$at"
}
gate_verdict_record() { # gate_verdict_record <rc> <root> — only a gate that ran and went green, and whose key did not move under it
  local rc="${1:-1}" root="${2:-}" kt
  [ "$rc" = 0 ] && [ -n "$GV_KEY" ] && [ -n "$root" ] || return 0
  # Recompute the key from the git state as it is NOW (with the settings read at
  # init): a file left behind, a commit or an amend under the
  # gate, origin/main or a tag fetched while it ran: each means the gate proved
  # something other than what its key says.
  kt="$(_gv_key "$root" "$GV_MODE" ${GV_ARGS[@]+"${GV_ARGS[@]}"})" || return 0
  [ "${kt%% *}" = "$GV_KEY" ] || return 0
  printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$GV_KEY" "$GV_TREE" "$GV_MODE" \
    "$(git -C "$root" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)" >> "$GV_FILE" 2>/dev/null || true
}
