#!/usr/bin/env bash
# Behaviour test (ADR 1237 P4): the next train's composition has ONE definition,
# and the Tracegate daemon's speculative prover builds exactly that tree.
#
#   compose   scripts/lib/train-compose.sh: red heads, deferrals, never-merge, bus
#             void + ready (request order, once each), the cap AFTER ordering;
#   one copy  drain-backlog.sh calls it and carries no second copy of the rule;
#   plan      the daemon's speculate_plan adds merge-train's own filters (a head
#             red in a train < 24 h ago) and its adaptive batches;
#   prove     speculate_one, against a throwaway repo with a stub `gh`: builds
#             origin/main + batch 1 in queue order with merge-train's merge, and the
#             tree it runs the lanes on IS the tree a train builds; then batch 1+2;
#             then nothing; a conflict is recorded, not proved; a yield (a gate
#             appeared) leaves the composition to prove again; a moved main is a
#             new composition; OPENWOP_DAEMON_SPECULATE=off does nothing.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/owp-train-compose.XXXXXX")"
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
check() { if [ "$2" = 0 ]; then echo "  ✓ $1"; pass=$((pass+1)); else echo "  ✗ $1${3:+ — $3}"; fail=$((fail+1)); fi; }
G() { git -c user.email=t@t -c user.name=t -c commit.gpgsign=false "$@"; }
# Hermetic heavy slot: run under scripts/heavy.sh (as every test now is), the holder
# exports OPENWOP_HEAVY_HELD and friends, and the daemon's prove_via_slot then reads
# "already inside the slot" and never queues the prove. Clear what the caller's slot
# leaked, as test-heavy.sh does; rows that need a value set their own.
# The same for the train's switches: this test runs INSIDE a gate, so a train started
# with OPENWOP_TRAIN_ADAPTIVE=off handed that to the daemon under test, and 7 rows went
# red in a two-hour gate whose code was fine (2026-12-22).
for v in $(env | sed -nE 's/^(OPENWOP_(HEAVY|TRAIN)_[A-Z0-9_]*)=.*/\1/p'); do unset "$v"; done

echo "▶ train composition (scripts/lib/train-compose.sh)"
mkdir -p "$T/home/.config/openwop"
compose() { # compose <pairs> <batch> → TRAIN_PRS
  ( export HOME="$T/home"; RED_LIST="$T/red.tsv"; DEFER="${DEFER_IN:-}"; TRAIN_SOLO="${SOLO_IN:-}"; . "$ROOT/scripts/lib/train-compose.sh"
    if [ -n "${ADMIT_REFUSE:-}" ]; then train_compose_admit() { [ "$2" != "$ADMIT_REFUSE" ]; }; fi
    train_compose app "$1" "$2"; printf '%s' "$TRAIN_PRS" )
}
: > "$T/red.tsv"
r="$(compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "1 2 3" ]; check "no filters: the drain's size order, kept" $? "$r"
printf 'app\t2\tb2\n' > "$T/red.tsv"
r="$(compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "1 3" ]; check "a PR red at THIS head is dropped" $? "$r"
r="$(compose '1:a1 2:b9 3:c3' 8)"
[ "$r" = "1 2 3" ]; check "...but not once its owner pushed a new head" $? "$r"
: > "$T/red.tsv"
printf '# user decision\napp#3\n' > "$T/home/.config/openwop/never-merge"
r="$(compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "1 2" ]; check "never-merge drops a PR" $? "$r"
rm -f "$T/home/.config/openwop/never-merge"
r="$(DEFER_IN='app#1' compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "2 3" ]; check "a deferral this pass drops a PR" $? "$r"
printf '# repo\tpr\taction\tsource\napp\t2\tvoid\tx\napp\t4\tready\tfirst\napp\t3\tready\tsecond\napp\t4\tready\tagain\nother\t1\tready\tx\n' > "$T/home/.config/openwop/requests.tsv"
r="$(compose '1:a1 2:b2 3:c3 4:d4 5:e5' 8)"
[ "$r" = "4 3 1 5" ]; check "bus: void drops; ready goes first, newest request first, once each; other repos ignored" $? "$r"
r="$(compose '1:a1 2:b2 3:c3 4:d4 5:e5' 2)"
[ "$r" = "4 3" ]; check "the cap applies AFTER ordering (a ready PR is never cut by size)" $? "$r"
rm -f "$T/home/.config/openwop/requests.tsv"
r="$(compose '' 8)"
[ -z "$r" ]; check "no PRs: an empty composition" $? "$r"

echo "▶ land alone (2026-12-25: the drain batched release PR #7619 with 7 others, twice)"
r="$(SOLO_IN='3' compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "3" ]; check "a release / land-alone PR is the whole train, and goes first" $? "$r"
r="$(SOLO_IN='2 3' compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "2" ]; check "...the first solo PR in queue order; another solo PR waits for its own train" $? "$r"
r="$(SOLO_IN='2 3' ADMIT_REFUSE=2 compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "3" ]; check "a solo PR the admit hook refuses waits; the next admitted solo PR trains alone" $? "$r"
r="$(SOLO_IN='9' compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "1 2 3" ]; check "a solo PR that is not eligible (red, draft, never-merge) changes nothing" $? "$r"
printf 'app\t3\tvoid\tx\n' > "$T/home/.config/openwop/requests.tsv"
r="$(SOLO_IN='3' compose '1:a1 2:b2 3:c3' 8)"
[ "$r" = "1 2" ]; check "a solo PR VOID on the bus is not selected" $? "$r"
rm -f "$T/home/.config/openwop/requests.tsv"
# train_solo_prs: the selection, against a stub gh that applies the real --jq.
mkdir -p "$T/solobin"
cat > "$T/solobin/gh" <<GHSTUB
#!/usr/bin/env bash
[ -e "$T/gh-fail" ] && exit 1
q=""; while [ \$# -gt 0 ]; do [ "\$1" = --jq ] && q="\$2"; shift; done
jq -r "\$q" "$T/solo.json"
GHSTUB
chmod +x "$T/solobin/gh"
cat > "$T/solo.json" <<'SOLOJSON'
[{"number":1,"isDraft":false,"labels":[],"headRefName":"feat/x","files":[{"path":"src/a.ts"}]},
 {"number":2,"isDraft":true,"labels":[],"headRefName":"feat/y","files":[{"path":"VERSION"}]},
 {"number":3,"isDraft":false,"labels":[],"headRefName":"feat/bump","files":[{"path":"VERSION"},{"path":"src/b.ts"}]},
 {"number":4,"isDraft":false,"labels":[],"headRefName":"docs/notes","files":[{"path":"releases.json"}]},
 {"number":5,"isDraft":false,"labels":[{"name":"bug"},{"name":"land-alone"}],"headRefName":"fix/z","files":[{"path":"src/c.ts"}]},
 {"number":6,"isDraft":false,"labels":[],"headRefName":"chore/release-v0.28.0","files":[{"path":"CHANGELOG.md"}]},
 {"number":7,"isDraft":false,"labels":[],"headRefName":"release-notes-fix","files":[{"path":"docs/VERSION.md"}]}]
SOLOJSON
r="$(PATH="$T/solobin:$PATH" bash -c '. "$1/scripts/lib/train-compose.sh"; train_solo_prs owner/repo main' _ "$ROOT")"
[ "$r" = "3 4 5 6" ]; check "solo = VERSION or releases.json changed, a release branch, or labelled land-alone; never a draft" $? "$r"
touch "$T/gh-fail"
PATH="$T/solobin:$PATH" bash -c '. "$1/scripts/lib/train-compose.sh"; train_solo_prs main' _ "$ROOT" >/dev/null 2>&1; rc=$?
rm -f "$T/gh-fail"
[ "$rc" != 0 ]; check "...a failed listing fails (the caller must not read it as none)" $? "rc=$rc"
grep -B4 'train_compose "\$name" "\$pairs" "\$batch"; prs="\$TRAIN_PRS"' "$ROOT/scripts/drain-backlog.sh" | grep -q 'if ! TRAIN_SOLO="\$(train_solo_prs "\$slug" "\$base"'
check "drain-backlog.sh sets TRAIN_SOLO before composing, and stops on a failed listing" $?
grep -B3 'plan="\$(speculate_plan "\$name" "\$pairs")"' "$ROOT/scripts/tracegate-daemon.sh" | grep -q 'TRAIN_SOLO="\$(cd "\$MAIN_CHECKOUT" && train_solo_prs main'
check "the prover sets TRAIN_SOLO the same way before it plans" $?
grep -q '^\. "\$ROOT/scripts/lib/train-compose.sh"' "$ROOT/scripts/drain-backlog.sh" \
  && grep -q 'train_compose "\$name" "\$pairs" "\$batch"; prs="\$TRAIN_PRS"' "$ROOT/scripts/drain-backlog.sh" \
  && grep -q 'batch="\$(train_batch_for "\$name")"' "$ROOT/scripts/drain-backlog.sh"
check "drain-backlog.sh selects through the shared rule" $?
! grep -qE 'requests\.tsv is produced|ready_prs=|casavoga\) batch=' "$ROOT/scripts/drain-backlog.sh"
check "...and carries no second copy of it (the prover would drift from it)" $?
grep -qE '^[[:space:]]*bash "\$ROOT/scripts/test-train-compose.sh"' "$ROOT/scripts/ci.sh"
check "ci.sh runs this test (a gate that never runs it guards nothing)" $?

echo "▶ the speculative prover (tracegate-daemon.sh speculate_plan / speculate_one)"
# A throwaway repo that carries the daemon and its libraries, so the daemon's
# ROOT, COMMON and MAIN_CHECKOUT are the throwaway's, never this checkout's.
G init -q --bare -b main "$T/origin.git"
G clone -q "$T/origin.git" "$T/repo" 2>/dev/null
mkdir -p "$T/repo/scripts/lib"
cp "$ROOT/scripts/tracegate-daemon.sh" "$T/repo/scripts/"
cp "$ROOT/scripts/lib/train-compose.sh" "$ROOT/scripts/lib/train-window.mjs" "$T/repo/scripts/lib/"
[ -f "$ROOT/scripts/lib/ci-claims.sh" ] && cp "$ROOT/scripts/lib/ci-claims.sh" "$T/repo/scripts/lib/"
(
  cd "$T/repo" || exit 1
  printf 'one\ntwo\nthree\nfour\nfive\n' > shared.txt; echo base > base.txt
  G add -A && G commit -qm base && G push -q origin main
  for n in 11 12 13 14; do
    G checkout -q -b "pr$n" main
    echo "pr $n" > "f$n.txt"; G add -A; G commit -qm "pr $n"; G push -q origin "pr$n"
  done
  # 15 edits the line 16 edits: whichever merges second conflicts.
  G checkout -q -b pr15 main; sed -i.bak 's/^three$/THREE-15/' shared.txt; rm -f shared.txt.bak; G commit -qam "pr 15"; G push -q origin pr15
  G checkout -q -b pr16 main; sed -i.bak 's/^three$/THREE-16/' shared.txt; rm -f shared.txt.bak; G commit -qam "pr 16"; G push -q origin pr16
  G checkout -q main
) || exit 1
oid() { git -C "$T/repo" rev-parse "pr$1"; }
mkdir -p "$T/bin" "$T/drain" "$T/ledger"
# `gh pr list` (the drain's listing) answers from $T/pairs; every call is recorded.
cat > "$T/bin/gh" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$T/gh-calls"
case "\$*" in *labels*) cat "$T/solo" 2>/dev/null || true ;; *) cat "$T/pairs" ;; esac
EOF
chmod +x "$T/bin/gh"
echo '{"v":1,"size":2,"history":[]}' > "$T/window.json"
daemon() { # daemon <shell code> — run it with the throwaway's daemon sourced; run_lane is a recorder
  ( cd "$T/repo" || exit 1
    export PATH="$T/bin:$PATH" HOME="$T/home" OPENWOP_DAEMON_SOURCE_ONLY=1 OPENWOP_TRACEGATE_LEDGER="$T/ledger" \
      OPENWOP_TRACEGATE_WORK="$T/work" OPENWOP_TRACEGATE_STDOUT_IS_LOG=1 OPENWOP_DRAIN_LOGS="$T/drain" \
      OPENWOP_TRAIN_WINDOW_FILE="$T/window.json" OPENWOP_TRAIN_RED_LEDGER="$T/train-red.tsv" OPENWOP_DAEMON_REPO_NAME=app
    . "$T/repo/scripts/tracegate-daemon.sh"
    set +e
    gate_live() { return 1; }; ensure_work_deps() { :; }; say() { echo "$*" >> "$T/say.txt"; }
    run_lane() { # records <lane> <tree>; RUN_LANE_RC=3 makes the first call yield as a gate would
      echo "$1 $(git -C "$WORK" rev-parse 'HEAD^{tree}')" >> "$T/lanes"
      [ "${RUN_LANE_RC:-0}" = 3 ] && return 3
      LANE_RC=0; LANE_FAILED=""; return 0; }
    eval "$1" )
}
train_tree() { # train_tree <pr>… — the tree merge-train.sh's build_train makes (its own merge command)
  rm -rf "$T/tt"; git -C "$T/repo" worktree add -q --detach "$T/tt" main 2>/dev/null
  local pr; for pr in "$@"; do G -C "$T/tt" merge -q --no-ff --no-edit -m "train: #$pr (pr$pr)" "$(oid "$pr")" >/dev/null 2>&1 || { echo conflict; return; }; done
  git -C "$T/tt" rev-parse 'HEAD^{tree}'; git -C "$T/repo" worktree remove -f "$T/tt" 2>/dev/null
}

echo "11:$(oid 11) 12:$(oid 12) 13:$(oid 13) 14:$(oid 14)" > "$T/pairs"
plan="$(daemon 'speculate_plan app "$(cat "$T/pairs")"')"
[ "$plan" = "11:$(oid 11) 12:$(oid 12)
13:$(oid 13) 14:$(oid 14)" ]; check "plan: the adaptive window (2) splits the composition into the train's batches" $? "$plan"
printf '13\t%s\t%s\n' "$(oid 13)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$T/train-red.tsv"
plan="$(daemon 'speculate_plan app "$(cat "$T/pairs")"')"
[ "$plan" = "11:$(oid 11) 12:$(oid 12) 14:$(oid 14)" ]; check "plan: a head red in a train < 24 h ago is dropped (merge-train's red_known)" $? "$plan"
printf '13\t%s\t%s\n' "$(oid 13)" "2020-01-01T00:00:00Z" > "$T/train-red.tsv"
plan="$(daemon 'speculate_plan app "$(cat "$T/pairs")"')"
[ "$(printf '%s\n' "$plan" | wc -l | tr -d ' ')" = 2 ]; check "plan: ...but not one red more than 24 h ago" $? "$plan"
: > "$T/train-red.tsv"
# Review of #6689: with the daemon's REAL say (stdout through logpipe, as under
# launchd with OPENWOP_TRACEGATE_STDOUT_IS_LOG=1), train_compose's "reordered by
# bus READY" and "VOID — skipped" lines landed in speculate_one's $(plan) as
# batches, every batch failed cat-file, and the prover proved nothing. Every plan
# line must be a batch, and the log lines must still reach the log.
mkdir -p "$T/home/.config/openwop"
printf 'app\t12\tready\tx\napp\t14\tvoid\tx\n' > "$T/home/.config/openwop/requests.tsv"
plan="$(daemon 'eval "$(grep -E "^(logpipe|say)\(\)" scripts/tracegate-daemon.sh)"; speculate_plan app "$(cat "$T/pairs")"' 2>"$T/plan-stderr")"
[ "$plan" = "12:$(oid 12) 11:$(oid 11) 13:$(oid 13)" ] && grep -q 'reordered by bus READY' "$T/plan-stderr" && grep -q '#14 is VOID' "$T/plan-stderr"
check "plan: with the real say and bus READY/VOID rows, the plan holds only batches (log lines go to the log)" $? "$plan"
rm -f "$T/home/.config/openwop/requests.tsv"
plan="$(daemon 'TRAIN_SOLO=13; speculate_plan app "$(cat "$T/pairs")"')"
[ "$plan" = "13:$(oid 13)" ]; check "plan: a solo PR is planned as its own one-PR train, as the drain builds it" $? "$plan"

daemon 'speculate_one'; rc=$?
want1="$(train_tree 11 12)"
got="$(tail -1 "$T/lanes" 2>/dev/null | cut -d' ' -f2)"
[ "$rc" = 0 ] && [ "$(wc -l < "$T/lanes" | tr -d ' ')" = 2 ] && [ "$got" = "$want1" ]
check "tick 1 proves main + batch 1 (#11 #12): both lanes run on the train's exact tree" $? "rc=$rc got=$got want=$want1"
row="$(tail -1 "$T/ledger/speculate-verdicts.tsv")"
[ "$(cut -f4 <<<"$row")" = 1 ] && [ "$(cut -f5 <<<"$row")" = "${want1:0:12}" ] && [ "$(cut -f6 <<<"$row")" = green ] \
  && [ "$(cut -f3 <<<"$row")" = "11:$(oid 11),12:$(oid 12)" ]
check "...and records the verdict: depth 1, its tree, green, the PR heads" $? "$row"
daemon 'OPENWOP_DAEMON_SPECULATE_DEPTH=1 speculate_one'; rc=$?
[ "$rc" = 1 ] && [ "$(wc -l < "$T/lanes" | tr -d ' ')" = 2 ]
check "OPENWOP_DAEMON_SPECULATE_DEPTH=1 stops after the next train's tree (batch 2 is not proved)" $? "rc=$rc"
daemon 'speculate_one'
want2="$(train_tree 11 12 13 14)"
got="$(tail -1 "$T/lanes" | cut -d' ' -f2)"
[ "$(wc -l < "$T/lanes" | tr -d ' ')" = 4 ] && [ "$got" = "$want2" ]
check "tick 2 proves the train after it: main + batches 1..2, in queue order" $? "got=$got want=$want2"
daemon 'speculate_one'; rc=$?
[ "$rc" = 1 ] && [ "$(wc -l < "$T/lanes" | tr -d ' ')" = 4 ]
check "tick 3: every batch within the depth is proven — nothing to do (returns 1 for the pre-gate)" $? "rc=$rc"

# A moved main is a new composition: proven again, on the new main.
( cd "$T/repo" && echo moved > moved.txt && G add -A && G commit -qm moved && G push -q origin main ) >/dev/null 2>&1
daemon 'speculate_one'
got="$(tail -1 "$T/lanes" | cut -d' ' -f2)"; want1b="$(train_tree 11 12)"
[ "$(wc -l < "$T/lanes" | tr -d ' ')" = 6 ] && [ "$got" = "$want1b" ] && [ "$want1b" != "$want1" ]
check "main moved: the next train's new tree is proven" $? "got=$got want=$want1b"

# A gate appeared mid-proof (run_lane yields 3): nothing is marked done.
echo "15:$(oid 15) 11:$(oid 11)" > "$T/pairs"
echo '{"v":1,"size":8,"history":[]}' > "$T/window.json"
n0="$(wc -l < "$T/ledger/speculate-done.tsv" | tr -d ' ')"
daemon 'RUN_LANE_RC=3 speculate_one'
n1="$(wc -l < "$T/ledger/speculate-done.tsv" | tr -d ' ')"
[ "$n0" = "$n1" ]; check "a yield to a gate marks nothing done (the composition is proved on a later tick)" $? "$n0 → $n1"
daemon 'speculate_one'
n2="$(wc -l < "$T/ledger/speculate-done.tsv" | tr -d ' ')"
[ "$n2" = $((n1 + 1)) ]; check "...and the next tick proves it" $? "$n1 → $n2"

# A conflict: a train cannot build it, so it is recorded and never proved.
echo "15:$(oid 15) 16:$(oid 16)" > "$T/pairs"
before="$(wc -l < "$T/lanes" | tr -d ' ')"
daemon 'speculate_one'; rc=$?
row="$(tail -1 "$T/ledger/speculate-verdicts.tsv")"
[ "$rc" = 0 ] && [ "$(cut -f6 <<<"$row")" = conflict ] && [ "$(cut -f9 <<<"$row")" = "#16" ] && [ "$(wc -l < "$T/lanes" | tr -d ' ')" = "$before" ] \
  && [ -z "$(git -C "$T/work" status --porcelain --untracked-files=no)" ]
check "a composition that does not merge is recorded as a conflict (naming the PR), not run, and leaves the work tree clean" $? "rc=$rc row=$row"
daemon 'speculate_one'; rc=$?
[ "$rc" = 1 ]; check "...and is not retried on the same main and heads" $? "rc=$rc"

: > "$T/gh-calls"
daemon 'OPENWOP_DAEMON_SPECULATE=off speculate_one'; rc=$?
[ "$rc" = 1 ] && [ ! -s "$T/gh-calls" ]; check "OPENWOP_DAEMON_SPECULATE=off: no listing, nothing proved" $? "rc=$rc"


echo "▶ the prove class (ADR 1237 P4; user decision 2026-12-08: the heavy slot, above agent)"
# A fake heavy.sh in the throwaway records how it is called and exits with
# $FAKE_HEAVY_RC; it never runs the command (that would run real lanes).
cat > "$T/repo/scripts/heavy.sh" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T/heavy-calls"
exit "\${FAKE_HEAVY_RC:-0}"
EOF
echo "11:$(oid 11) 12:$(oid 12) 13:$(oid 13) 14:$(oid 14)" > "$T/pairs"
: > "$T/ledger/speculate-done.tsv"; : > "$T/ledger/speculate-attempts.tsv"; : > "$T/heavy-calls"
before="$(wc -l < "$T/lanes" | tr -d ' ')"
daemon 'speculate_one'; rc=$?
call="$(head -1 "$T/heavy-calls")"
[ "$rc" = 0 ] && [[ "$call" == "--class prove tracegate-daemon:prove -- /bin/bash "*"/repo/scripts/tracegate-daemon.sh prove-composition "* ]] \
  && [ "$(wc -l < "$T/lanes" | tr -d ' ')" = "$before" ]
check "speculate_one proves through heavy.sh --class prove (owner tracegate-daemon:prove), not in its own process" $? "rc=$rc call=$call"
: > "$T/heavy-calls"
rm -f "$T/say.txt"
daemon 'FAKE_HEAVY_RC=75 speculate_one'; rc=$?
[ "$rc" = 0 ] && grep -q "next tick re-plans" "$T/say.txt" && [ "$(wc -l < "$T/lanes" | tr -d ' ')" = "$before" ]
check "a prove that gives up in the slot (75) ends the tick's prove step, loudly, and runs nothing outside the slot" $? "rc=$rc $(cat "$T/say.txt" 2>/dev/null)"
: > "$T/heavy-calls"
daemon 'OPENWOP_DAEMON_PROVE_SLOT=off speculate_one'; rc=$?
[ "$rc" = 0 ] && [ ! -s "$T/heavy-calls" ] && [ "$(wc -l < "$T/lanes" | tr -d ' ')" -gt "$before" ]
check "OPENWOP_DAEMON_PROVE_SLOT=off proves in the daemon's own process, as before" $? "rc=$rc"
daemon 'OPENWOP_HEAVY_HELD=4242 prove_via_slot'; rc=$?
[ "$rc" = 1 ]; check "already inside the slot (OPENWOP_HEAVY_HELD): no second heavy.sh" $? "rc=$rc"

# The tick: busy with a suite but no gate -> only the prove step, queued in the slot.
# A nightly that just ran, so the 01:00–05:59 local window does not make the
# idle tick run `nightly` instead (this row was a date bomb: red 01–05 local).
date +%s > "$T/ledger/nightly.last"
TICK_STUBS='take_lock() { return 0; }; broker_stale() { return 1; }; OPENWOP_DAEMON_YIELD=legacy
  speculate_one() { echo speculate >> "$T/tick-calls"; return 1; }; pregate_one() { echo pregate >> "$T/tick-calls"; return 1; }
  nightly() { echo nightly >> "$T/tick-calls"; }; package_record_due() { return 1; }'
: > "$T/tick-calls"
daemon "$TICK_STUBS; busy() { return 0; }; tick" >/dev/null 2>&1
[ "$(paste -sd, "$T/tick-calls")" = speculate ]
check "a tick busy with a suite (no gate) runs only the prove step" $? "$(paste -sd, "$T/tick-calls")"
: > "$T/tick-calls"
daemon "$TICK_STUBS; busy() { return 0; }; OPENWOP_DAEMON_PROVE_SLOT=off tick" >/dev/null 2>&1
[ ! -s "$T/tick-calls" ]; check "...but skips when the prove slot is off (the old rule)" $? "$(paste -sd, "$T/tick-calls")"
: > "$T/tick-calls"
daemon "$TICK_STUBS; busy() { return 0; }; gate_live() { return 0; }; tick" >/dev/null 2>&1
[ ! -s "$T/tick-calls" ]; check "...and always skips while a gate is live" $? "$(paste -sd, "$T/tick-calls")"
: > "$T/tick-calls"
daemon "$TICK_STUBS; busy() { return 1; }; tick" >/dev/null 2>&1
[ "$(paste -sd, "$T/tick-calls")" = speculate,pregate ]
check "an idle machine: the usual order (prove, then pre-gate)" $? "$(paste -sd, "$T/tick-calls")"

# Holding the slot as prove: yield mid-run to a train or pre-pr queued behind it.
mkdir -p "$T/q"
yq() { daemon "export OPENWOP_HEAVY_QUEUE_DIR=$T/q; yield_mid_run"; }
rm -f "$T/q"/*; printf 'wt:ci waiting since 2026-12-08T00:00:00Z class=pre-pr aged=fifo\n' > "$T/q/1-1"
OPENWOP_DAEMON_PROVING=1 yq; r1=$?
OPENWOP_DAEMON_PROVING= yq; r2=$?
[ "$r1" = 0 ] && [ "$r2" = 1 ]; check "proving: a queued pre-pr waiter makes it yield (and only while proving)" $? "$r1/$r2"
rm -f "$T/q"/*; printf 'drain:app waiting since 2026-12-08T00:00:00Z\n' > "$T/q/1-1"
OPENWOP_DAEMON_PROVING=1 yq; r1=$?
[ "$r1" = 0 ]; check "proving: an older copy's class-less train ticket (by owner name) makes it yield" $? "$r1"
rm -f "$T/q"/*; printf 't:agent-run waiting since 2026-12-08T00:00:00Z class=agent aged=fifo\n' > "$T/q/1-1"; printf 'x:main-health waiting since 2026-12-08T00:00:00Z class=health\n' > "$T/q/1-2"
OPENWOP_DAEMON_PROVING=1 yq; r1=$?
[ "$r1" = 1 ]; check "proving: agent and health waiters do not (prove outranks them)" $? "$r1"
rm -f "$T/repo/scripts/heavy.sh"
echo
echo "train-compose: $pass/$((pass + fail)) passed"
[ "$fail" -eq 0 ]
