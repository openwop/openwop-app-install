#!/usr/bin/env bash
# ADR 1237 P2 — the warm-pool verdict A/B runs OFF the gate in report mode
# (2026-12-19), and nowhere does that change what a gate decides. Since the same day the
# gate's backend lanes run WARM (user decision reversing B); only the in-gate A/B runs cold.
#
#   1. scripts/ci.sh's "proofline A/B setup" block, extracted and run for each
#      Tracegate mode × OPENWOP_PROOFLINE_AB value: report (and unset) never sets up
#      the in-gate pass; `on`, `off` and an unknown value keep it exactly as before
#      (a typo of `on` must never become report). Enforce never ran it.
#   2. scripts/tracegate-daemon.sh's proofline_ab_nightly, sourced: it runs the warm
#      pass at the work tree and logs a P0 to ab-diffs.tsv; it yields to a gate
#      before starting; with no cold verdicts it does nothing.
#   3. nightly(): runs the A/B after nightly.last in report mode only, and a
#      backend run_lane gets the directory its cold verdicts go to.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-ab-offgate.XXXXXX")"
trap '[ -n "${KEEP_TMP:-}" ] || rm -rf "$T"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }

# ── 1. the gate ──────────────────────────────────────────────────────────────
echo "▶ proofline A/B: the gate's setup (scripts/ci.sh)"
CI="$ROOT/scripts/ci.sh"
if [ "$(grep -c '^# >>> proofline A/B setup' "$CI")" = 1 ] && [ "$(grep -c '^# <<< proofline A/B setup' "$CI")" = 1 ]; then
  ok "ci.sh carries exactly one proofline A/B setup block"
else
  bad "ci.sh proofline A/B setup markers missing or repeated"
fi
BLOCK="$(awk '/^# >>> proofline A\/B setup/ { f = 1 } f { print } /^# <<< proofline A\/B setup/ { f = 0 }' "$CI")"
setup() { # setup <tracegate mode> <OPENWOP_PROOFLINE_AB or -unset-> → "ingate=<0|1> verdicts=<0|1> pool=<warm|cold>"
  ( export TMPDIR="$T"; BE_TG_MODE="$1"; unset BE_POOL BE_POOL_ENV
    if [ "$2" = -unset- ]; then unset OPENWOP_PROOFLINE_AB; else export OPENWOP_PROOFLINE_AB="$2"; fi
    eval "$BLOCK" >/dev/null
    v=0; case " ${BE_POOL_ENV[*]} " in *OPENWOP_VITEST_VERDICTS=*) v=1 ;; esac
    p="${BE_POOL:-unset}"; case " ${BE_POOL_ENV[*]:-} " in *" OPENWOP_VITEST_POOL=$p "*) ;; *) p="mismatch:${BE_POOL:-unset}/${BE_POOL_ENV[*]:-}" ;; esac
    echo "ingate=$([ -n "$PROOFLINE_AB_DIR" ] && [ -d "$PROOFLINE_AB_DIR" ] && echo 1 || echo 0) verdicts=$v pool=$p" )
}
expect_setup() { # expect_setup <tg mode> <ab> <want> <label>
  local got; got="$(setup "$1" "$2")"
  [ "$got" = "$3" ] && ok "$4 ($1, OPENWOP_PROOFLINE_AB=$2): $got" || bad "$4 ($1, OPENWOP_PROOFLINE_AB=$2): got '$got', want '$3'"
}
expect_setup shadow -unset- "ingate=0 verdicts=0 pool=warm" "report by default: no in-gate warm pass, no cold verdicts, the gate runs warm"
expect_setup shadow report "ingate=0 verdicts=0 pool=warm" "report: off the gate, the gate runs warm"
expect_setup off report "ingate=0 verdicts=0 pool=warm" "report with Tracegate off: off the gate, warm"
expect_setup shadow on "ingate=1 verdicts=1 pool=cold" "on: in the gate, enforcing, as before; its baseline pass runs cold"
expect_setup off on "ingate=1 verdicts=1 pool=cold" "on with Tracegate off: in the gate, as before, cold"
expect_setup shadow enforce "ingate=1 verdicts=1 pool=cold" "an unknown value is treated as on, never as report"
expect_setup shadow off "ingate=1 verdicts=1 pool=cold" "off: the old path (the lane prints skipped)"
expect_setup enforce on "ingate=0 verdicts=0 pool=warm" "enforce never ran the A/B, and runs warm"
# The pool the block chose is the one every lane and the red recheck inherit.
grep -q '^export OPENWOP_VITEST_POOL="\$BE_POOL"$' "$CI" && ok "ci.sh exports the pool the setup block chose" || bad "ci.sh no longer exports OPENWOP_VITEST_POOL=\"\$BE_POOL\""
# The verdict that follows is untouched: report forces the A/B's exit to 0, any other
# value fails the gate on it. Read from ci.sh, so a change there reds this test.
grep -q '^if \[ "\$ab_lane_rc" -ne 0 \] && \[ "\${OPENWOP_PROOFLINE_AB:-report}" = report \]; then' "$CI" \
  && grep -q '^\[ "\$ab_lane_rc" -eq 0 \] || { echo "warm-pool verdict A/B FAILED' "$CI" \
  && ok "the gate still fails on an A/B P0 outside report mode (verdict lines unchanged)" || bad "the A/B verdict lines in ci.sh changed"

# ── 2. the daemon's pass ─────────────────────────────────────────────────────
echo "▶ proofline A/B: the daemon's nightly pass (scripts/tracegate-daemon.sh)"
W="$T/work"; mkdir -p "$W/scripts/lib" "$W/backend/typescript"
cp "$ROOT/scripts/lib/proofline-ab-lane.sh" "$ROOT/scripts/lib/proofline-ab.mjs" "$ROOT/scripts/lib/entry-module.mjs" "$W/scripts/lib/"
git -C "$W" init -q -b main . && git -C "$W" -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q --allow-empty -m w
cat > "$T/warm-stub.sh" <<'STUB'
echo run >> "$STUB_MARK"
printf '%s\n' '{"file":"test/a.test.ts","pool":"warm","state":"passed"}' '{"file":"test/b.test.ts","pool":"warm","state":"failed"}' > "$OPENWOP_VITEST_VERDICTS"
exit 1
STUB
daemon() { # daemon <bash snippet> — run it with the daemon's functions, every path inside $T
  ( export OPENWOP_DAEMON_SOURCE_ONLY=1 OPENWOP_TRACEGATE_LEDGER="$T/ledger" OPENWOP_TRACEGATE_WORK="$W" OPENWOP_TRACEGATE_TOOLS="$T/tools" \
      OPENWOP_TRACEGATE_STDOUT_IS_LOG=1 STUB_MARK="$T/mark" OPENWOP_PROOFLINE_AB_WARM_CMD="bash $T/warm-stub.sh" TMPDIR="$T"
    unset OPENWOP_PROOFLINE_AB
    # shellcheck source=tracegate-daemon.sh
    . "$ROOT/scripts/tracegate-daemon.sh"
    COMMON="$T/common"; LOG="$T/ledger/daemon.log"
    gate_live() { [ -e "$T/gate" ]; }; yield_mid_run() { gate_live; }
    eval "$1" ) >/dev/null 2>&1
}
cold() { local d="$T/ab$1"; rm -rf "$d"; mkdir -p "$d"; : > "$d/exclude.txt"
  [ "$2" = empty ] || printf '%s\n' '{"file":"test/a.test.ts","pool":"cold","state":"passed"}' '{"file":"test/b.test.ts","pool":"cold","state":"passed"}' > "$d/cold.jsonl"; echo "$d"; }
rm -f "$T/mark"; d="$(cold 1 full)"; daemon "proofline_ab_nightly '$d'"; rc=$?
[ "$rc" = 0 ] && [ -s "$T/mark" ] && grep -q $'\ttest/b.test.ts\tpassed\tfailed\t' "$T/common/proofline/ab-diffs.tsv" 2>/dev/null \
  && ok "a warm-red/cold-green file is logged as a P0 in ab-diffs.tsv, and report mode returns 0" \
  || bad "the daemon pass: rc $rc, warm ran: $([ -s "$T/mark" ] && echo yes || echo no), ab-diffs: $(cat "$T/common/proofline/ab-diffs.tsv" 2>/dev/null)"
ls "$T/ledger/daemon-logs/"*-proofline-ab-warm.log >/dev/null 2>&1 && ok "...and the warm pass's log is kept beside the daemon's" || bad "the P0's warm log was not kept"
[ ! -d "$d" ] && ok "...and its scratch directory is removed" || bad "the A/B scratch directory was left behind"
rm -f "$T/mark"; d="$(cold 2 full)"; touch "$T/gate"; daemon "proofline_ab_nightly '$d'"; rc=$?; rm -f "$T/gate"
[ "$rc" = 3 ] && [ ! -e "$T/mark" ] && ok "a live gate: it yields (3) before the warm pass starts" || bad "with a gate live: rc $rc, warm ran: $([ -e "$T/mark" ] && echo yes || echo no)"
rm -f "$T/mark"; d="$(cold 3 empty)"; daemon "proofline_ab_nightly '$d'"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$T/mark" ] && ok "no cold verdicts: nothing to compare, no warm pass" || bad "no cold verdicts: rc $rc, warm ran: $([ -e "$T/mark" ] && echo yes || echo no)"

# The comparator itself, run through a SYMLINKED path (macOS TMPDIR is /var/…, a
# symlink to /private/var/…): its hand-rolled entry guard made it exit 0 having
# compared nothing, which under OPENWOP_PROOFLINE_AB=on is a P0 read as green.
mkdir -p "$T/real"; cp "$ROOT/scripts/lib/proofline-ab.mjs" "$ROOT/scripts/lib/entry-module.mjs" "$T/real/"; ln -s "$T/real" "$T/link"
d="$(cold 4 full)"; printf '%s\n' '{"file":"test/a.test.ts","pool":"warm","state":"passed"}' '{"file":"test/b.test.ts","pool":"warm","state":"failed"}' > "$d/warm.jsonl"
OPENWOP_PROOFLINE_AB=on node "$T/link/proofline-ab.mjs" --cold "$d/cold.jsonl" --warm "$d/warm.jsonl" --exclude-list "$d/exclude.txt" >"$T/cmp.out" 2>&1; rc=$?
[ "$rc" = 1 ] && grep -q 'warm-leak: test/b.test.ts' "$T/cmp.out" && ok "the comparator run through a symlinked path still compares, and a P0 under on is exit 1" || bad "comparator via a symlinked path: rc $rc, output '$(head -c 200 "$T/cmp.out")'"

# ── 3. nightly() wiring ──────────────────────────────────────────────────────
echo "▶ proofline A/B: nightly() wiring"
night() { # night <OPENWOP_PROOFLINE_AB or -unset-> → the calls, in order
  rm -f "$T/calls" "$T/ledger/nightly.last"
  daemon "$( [ "$1" = -unset- ] || echo "export OPENWOP_PROOFLINE_AB='$1';" )
    checkout_work() { return 0; }
    run_lane() { echo \"run_lane \$1 dir=\$([ -n \"\${PL_AB_DIR:-}\" ] && echo set || echo none)\" >> '$T/calls'; [ \"\$1\" != backend ] || [ -z \"\${PL_AB_DIR:-}\" ] || echo x > \"\$PL_AB_DIR/cold.jsonl\"; return 0; }
    proofline_ab_nightly() { echo \"ab last=\$([ -f '$T/ledger/nightly.last' ] && echo yes || echo no) cold=\$([ -s \"\$1/cold.jsonl\" ] && echo yes || echo no)\" >> '$T/calls'; }
    nightly"
  tr '\n' ';' < "$T/calls" 2>/dev/null
}
got="$(night -unset-)"; want="run_lane backend dir=set;run_lane frontend dir=set;ab last=yes cold=yes;"
[ "$got" = "$want" ] && ok "report (default): the lanes record cold verdicts, then the A/B runs after nightly.last" || bad "report nightly: '$got' (want '$want')"
for m in on off; do
  got="$(night "$m")"; want="run_lane backend dir=none;run_lane frontend dir=none;"
  [ "$got" = "$want" ] && ok "$m: the nightly runs no A/B (on runs it in the gate)" || bad "$m nightly: '$got' (want '$want')"
done
grep -qF '[ "$lane" = backend ] && [ "$mode" = shadow ] && [ -n "${PL_AB_DIR:-}" ] && extra+=(OPENWOP_VITEST_VERDICTS="$PL_AB_DIR/cold.jsonl")' "$ROOT/scripts/tracegate-daemon.sh" \
  && ok "run_lane's backend shadow run records cold verdicts into the A/B directory" || bad "run_lane no longer records the nightly's cold verdicts"

echo
if [ "$fail" -eq 0 ]; then echo "proofline A/B off-gate: $pass passed"; else echo "proofline A/B off-gate: $fail FAILED, $pass passed"; exit 1; fi
