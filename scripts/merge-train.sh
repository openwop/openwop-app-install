#!/usr/bin/env bash
# merge-train.sh — gate SEVERAL pull requests in ONE `npm run ci`, then merge them.
#
#   scripts/merge-train.sh 4316 4319            # gate both together, merge on green
#   scripts/merge-train.sh --dry-run 4316 4319  # build the train and report; no gate
#   scripts/merge-train.sh --no-merge 4316      # gate the train; leave merging to you
#   scripts/merge-train.sh --no-bisect 4316 4319  # a red train stops instead of bisecting
#   scripts/merge-train.sh --gate-ref <sha>     # gate origin/main + one commit; merge nothing
#
# --gate-ref (ADR 0976) is a PROBE: it builds origin/main plus the given commit
# under the same lock, worktree and installs as a train, runs one gate, and exits
# 0 (green) or 1 (red). scripts/batch.sh uses it to bisect a red batch over its
# merges. It merges nothing, so it needs no PR and never bisects itself.
#
# WHY. The gate is ~45 minutes and one runs at a time on a machine, so N pull
# requests gated one by one cost N gates PLUS the queue between them — measured
# 2026-10-01: gates that take 45 minutes spent one to two hours each waiting for
# the previous one. Twice that day two PRs were gated as one by hand and each
# time it saved a full cycle. This makes that the default shape.
#
# WHAT IS TESTED IS WHAT LANDS. The train is `origin/main` plus each PR head
# merged in the order given. If `origin/main` has not moved by the time the gate
# is green, merging the same heads in the same order produces the SAME TREE, and
# this script checks that it did (tree hash of the new main == tree hash that was
# gated). If main moved underneath, it REFUSES to merge and says so: the tested
# tree is no longer the tree that would land.
#
# A RED TRAIN BISECTS ITSELF (ADR 0880 P0). With more than one PR, the train is
# split in half and the first half re-gated on `origin/main`. A green half
# merges (with the same tree check as a whole train), the other half is re-gated
# on the new main; a red half splits again, down to the single PR that reds it.
# The culprit is named and left open; everything else lands. Each sub-gate is a
# full gate, so this costs about log2(N) extra gates — far less than the human
# loop it replaces, and much less once Tracegate enforcement selects tests.
# `--no-bisect` restores the old stop-on-red behaviour.
# CORRECTED 2026-12-01 (tracegate-ci 720b219): BOTH halves are gated on the same
# main before either is acted on; then green halves merge (same tree check; a
# second green half finds main moved and is rebuilt and re-gated) and red halves
# recurse on the new main. And before any red is bisected or blamed, Tracegate's
# verdict is asked: `do-not-bisect:load|environment` STOPS the train, merging
# nothing more, blaming no PR and recording no red head (see train_verdict).
#
# A RED THAT IS NOT A PR (2026-11-29). Before bisecting, the train re-runs each
# failing test file ALONE on the train tree. If every one passes alone, the red
# belongs to the suite or the machine, not to a PR: bisecting it costs hours and
# finds no culprit (MEASURED 11-28/29: every openwop-app train, both halves of
# every bisect, red on the SAME one test — DGATE-3, then RUNCASC-1 — that passed
# alone; casavoga and decktalk trains held the machine's one heavy slot ~4 h each).
# So the train re-gates ONCE; if it reds the same way again it stops, names the
# test, and leaves every PR open as NOT-A-PR, without bisecting. A file that fails
# alone, or a red with no readable failing files, bisects exactly as before.
# OPENWOP_TRAIN_FLAKE_CHECK=0 turns this off. The failing files come from the
# Tracegate red packets the gate wrote (OPENWOP_TRAIN_RED_FILES_CMD overrides;
# it gets the gate's start time as $1 and prints repo-relative paths), and each
# runs with OPENWOP_TRAIN_ISOLATE_CMD (gets the path, exit 0 = passed) or vitest.
#
# A HEAD THAT WAS ALREADY RED IS NOT RE-GATED (2026-11-30). A PR the train named
# as a culprit is recorded with its head commit in <git-common-dir>/train-red-heads.tsv.
# A later train SKIPS that PR while its head is unchanged (for 24 h), and says so:
# MEASURED 11-29, #6391 carried a real RUNCASC-1 red into five trains in a row, each
# ~25 min plus a bisect, because the drain re-selected it every time. Push a fix (a
# new head) and it is gated again; OPENWOP_TRAIN_RETRY_RED=1 gates it anyway.
#
# ONLY HEADS THAT ALREADY PASSED (2026-11-30, opt-in). OPENWOP_TRAIN_REQUIRE_READY=1
# drops, with a SKIP line, every PR whose exact head scripts/train-ready.mjs does not
# call READY (a green Tracegate pre-gate verdict), so a train tests only the
# combination. Pick the PRs with `node scripts/train-ready.mjs --candidates`.
#
# MAIN MOVED DURING THE GATE: the train is rebuilt on the new main and re-gated
# once (OPENWOP_TRAIN_RETRIES, default 1) instead of being abandoned. Under
# Tracegate the re-gate only runs what the new commits can affect.
# EXCEPT (ADR 1228) when main moved ONLY by docs-only merges (scripts/docs-lane.sh)
# that no test of the train can see: the static checks run on the gated tree plus
# those docs, and the train lands; main's final tree must then be exactly that
# overlay. Any doubt is the old rebuild-and-re-gate (see docs_moved_ok).
#
# ADR 1229 — FLAKY, ADAPTIVE, DELTA (2026-12-03). Each has its own off switch;
# OPENWOP_TRAIN_ADR1229=off turns all five off at once.
#  D1 A FLAKY RED LANDS (OPENWOP_TRAIN_FLAKY=off). The red is classed from the
#     gate's Tracegate red packets (scripts/lib/train-flaky.mjs). When EVERY
#     failing file failed by timeout or load (never a wrong value), none is in a
#     critical area (auth, tenant data and erasure, payments, migrations,
#     secrets/BYOK: by path, by an explicit list, or by the source its stack runs
#     through), every one is a backend file, and every one passes ALONE on the
#     train tree, the train re-gates the SAME tree once with those files moved
#     into the gate's one-worker serial lane (OPENWOP_CI_EXTRA_SERIAL_LIST). It
#     does not land on the red gate itself: ci.sh stops at its first red lane, so
#     every lane after it never ran on that tree. A green re-gate lands as
#     GREEN-WITH-FLAKY, never a plain pass: <git-common-dir>/train-flaky.tsv, the
#     Tracegate triage log (for files that were misses), a note on each red
#     packet, and a `flaky-landed` event on the release bus. A critical file that
#     passes alone stops the train as NOT A PR, unretried; a wrong-value assertion
#     is handled as a real red (verdict, then bisect), never retried as a flake.
#  D2 ADAPTIVE BATCHES (OPENWOP_TRAIN_ADAPTIVE=off). More PRs than the window
#     (scripts/lib/train-window.mjs: start 5, +1 per green batch, halved when a
#     batch names a culprit, floor 2, cap 8) are gated as consecutive batches in
#     one invocation, each on the main the one before it left.
#  D2 RETRY BEFORE BISECT (OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off). A red that no
#     packet attributes to a test file (a static check, an exit-137 death) is
#     re-gated once before it is bisected. A file that fails alone, or a wrong
#     value, is not: re-running a deterministic red only repeats it.
#  D2 ONE-SIDED BISECTION (OPENWOP_TRAIN_ONE_SIDED=off). The left half is gated
#     first. Green: it merges, and the right half rebuilt on the new main is the
#     very tree the whole train gated red, so it is known red without a gate
#     (checked by tree hash; any difference gates it). Red: the right half is
#     gated too, as before, so Tracegate's sibling verdict still sees both.
#  D3 DELTA RE-GATE (OPENWOP_TRAIN_DELTA_REGATE=off). When main moved by more than
#     docs, the train is rebuilt on the new main and the re-gate is still a full
#     `npm run ci` on that exact merged tree, but each vitest lane may be forced
#     to Tracegate enforce, so it runs only the files whose footprints the new
#     commits touch (plus the audit). scripts/lib/train-delta.mjs refuses (a full
#     re-gate) on any path footprints cannot see, a lane with no full run in
#     24 h, or a lane with an uncleared Tracegate hole. The final tree check is
#     unchanged.
#
# THE RELEASE BUS (ADR 0991) — the train publishes its start, rebuilds and
# result to the cross-machine bus (scripts/lib/release-bus.mjs) and holds an
# `active` lease while it gates, so the other machines can see it. Before
# gating it WARNS if another machine holds a live gate or deploy lease. All of
# it is advisory: it never waits, never refuses and never changes this
# script's exit status (OPENWOP_RELEASE_BUS=off turns it off).
#
# THE TRAIN ALLOCATES PACK VERSIONS (ADR 1199). A repo that ships
# `scripts/train-allocate-versions.sh` gets it run after each car merges into
# the train: `<hook> allocate <tree-before-the-car> <car-head> <origin/main>`,
# from the train worktree, before any install. The hook gives each pack the car
# changed without moving its version past the train so far the next free
# version, and regenerates what follows from it with the repo's own tools. Any
# change it makes is committed to the train as `train: allocate versions for
# #N`, so it is part of the tree that is gated. Authors stop picking numbers,
# and siblings stop conflicting on them. Without the hook nothing changes.
# When a car's merge into the train CONFLICTS, the hook is asked first
# (`<hook> resolve <tree-before> <car-head> <origin/main>`): it may resolve
# conflicts in files it derives (a version line, a digest, a lock its tools
# regenerate), never anything else, and the allocation that follows regenerates
# them. Any conflict it leaves stops the train exactly as before.
# A car with an allocation or a resolved merge cannot be landed as it stands:
# GitHub's merge of its head would not contain the bump (or would refuse the
# conflict). At landing, once main's tree is checked to be the train's tree
# before that car and its head is re-checked, the train pushes ONE commit to
# the PR branch, without force: parents the gated head and main's tip (what
# GitHub's "Update branch" makes), tree the gated tree after that car
# (`git commit-tree`, the object that was gated, not a recomputation). Then
# `gh pr merge --match-head-commit <that commit>` lands it as usual: main is
# its ancestor, so the merge is conflict-free and its tree is the gated tree,
# checked after each such car. GitHub stays the only writer to main. The final
# check (main's tree == the gated tree) is unchanged. OPENWOP_TRAIN_ALLOCATE=off
# skips the hook (a car that needed it then reds the gate's version checks).
#
# It never passes `--delete-branch` (CLAUDE.md: deleting a base branch closes the
# PRs stacked on it), and it verifies every merge with `gh pr view` instead of
# trusting `gh pr merge`'s exit code, which is non-zero from a worktree even when
# the merge landed.
set -euo pipefail
# Every heavy step this train takes (its installs, `npm run ci`'s own re-exec) queues
# as a TRAIN, whether or not the train was launched inside the slot: the drain
# launches a remote-first train unslotted (ADR 0863 D9 P6), and ci.sh's owner
# `<repo>-train:ci` would otherwise rank as pre-pr, with a 3 h max hold.
export OPENWOP_HEAVY_CLASS="${OPENWOP_HEAVY_CLASS:-train}"
# A signal can enter Bash's EXIT trap with $? == 0 even though the process
# terminates with that signal. Make interrupted trains explicit nonzero exits
# before the bus/claim/lock cleanup hooks publish their result (ADR 0991).
trap 'exit 130' INT
trap 'exit 143' TERM

DRY_RUN=0
DO_MERGE=1
BISECT=1
RETRIES="${OPENWOP_TRAIN_RETRIES:-1}"
PRS=()
GATE_REF=""
for arg in "$@"; do
  case "$arg" in
    --gate-ref=*) GATE_REF="${arg#--gate-ref=}"; DO_MERGE=0; BISECT=0 ;;
    --dry-run) DRY_RUN=1 ;;
    --no-merge) DO_MERGE=0 ;;
    --no-bisect) BISECT=0 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    ''|*[!0-9]*) echo "merge-train: not a PR number: $arg" >&2; exit 2 ;;
    *) PRS+=("$arg") ;;
  esac
done
if [ -n "$GATE_REF" ]; then
  [ "${#PRS[@]}" -eq 0 ] || { echo "merge-train: --gate-ref takes no PR numbers" >&2; exit 2; }
  PRS=(ref)
elif [ "${#PRS[@]}" -eq 0 ]; then
  echo "usage: scripts/merge-train.sh [--dry-run|--no-merge|--no-bisect] <pr> [<pr>…] | --gate-ref=<sha>" >&2
  exit 2
fi
# OPENWOP_TRAIN_RETRY_RED is an instruction to THIS script (gate a known-red head
# anyway). Read it once and drop it from the environment, so it never reaches the
# gate. MEASURED 2026-12-01: a train launched with it set leaked it into ci.sh,
# whose test-merge-train-bisect.sh then saw its "known-red head" case gated
# instead of skipped, and the train went red in every bisect half on that test.
TRAIN_RETRY_RED="${OPENWOP_TRAIN_RETRY_RED:-0}"
unset OPENWOP_TRAIN_RETRY_RED
# OPENWOP_TRAIN_EXPECT_HEADS ("<pr>:<sha> …", from the drain, ADR 1230 D5) is the
# same kind of instruction: read once, kept from the gate and its train self-tests.
TRAIN_EXPECT_HEADS="${OPENWOP_TRAIN_EXPECT_HEADS:-}"
unset OPENWOP_TRAIN_EXPECT_HEADS
# ADR 1229 switches (see the header). Read once; the master switch wins.
on1229() { [ "${OPENWOP_TRAIN_ADR1229:-on}" != off ] && [ "${!1:-on}" != off ]; }
# The serial-lane list is an instruction from THIS script to one gate. A value
# inherited from a caller (a train run from inside another train's gate) must
# never reach any gate of this train.
unset OPENWOP_CI_EXTRA_SERIAL_LIST
# One Tracegate train id per invocation (never inherited: a train run from inside
# another train's gate, as the self-tests do, is a different train). Each gate also
# gets its own PRs in TRACEGATE_TRAIN_PRS (gate_train). Red packets record both, and
# the bisect verdict reads them to tell sibling halves apart (see train_verdict).
TRACEGATE_TRAIN_ID="train-$(hostname -s 2>/dev/null || hostname)-$(date -u +%Y%m%dT%H%M%SZ)-$$"
export TRACEGATE_TRAIN_ID

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMON="$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON")"
# One persistent train worktree per clone, beside the main checkout, so its
# node_modules survive between trains (a fresh install is minutes of the saving).
TRAIN="${OPENWOP_TRAIN_DIR:-$(dirname "$MAIN_CHECKOUT")/$(basename "$MAIN_CHECKOUT")-train}"
# The lock is per CLONE, never per train dir. It used to be "${TRAIN}.lock", so
# OPENWOP_TRAIN_DIR silently minted a SEPARATE lock and two trains ran at once,
# neither seeing the other (MEASURED 2026-10-14: slot 74 held
# ../openwop-app-train74.lock while ../openwop-app-train.lock was absent).
# A custom train dir still serialises against every other train on this clone.
# OPENWOP_TRAIN_LOCK exists for self-tests that run this script against the real
# clone from inside a live train's gate; never set it to run a second train.
TRAIN_LOCK="${OPENWOP_TRAIN_LOCK:-${MAIN_CHECKOUT}-train.lock}"
# The release branch the train builds on and lands into: the remote's default
# branch (origin/HEAD), as drain-backlog.sh reads it, else `main`. Book AI's is
# `bookai/main`, and a train hardcoded to origin/main could not run there
# (2026-12-15; its #402 was gated by hand). OPENWOP_TRAIN_BASE overrides. The
# comments below say "main" for this branch.
# `|| true`: this script runs under `set -euo pipefail`, and a clone with no
# origin/HEAD (every self-test fixture) must fall back to main, not exit here.
TRAIN_BASE="${OPENWOP_TRAIN_BASE:-$(git -C "$ROOT" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)}"
TRAIN_BASE="${TRAIN_BASE:-main}"
BASE_REF="origin/$TRAIN_BASE"

say() { printf '\n\033[1m▶ %s\033[0m\n' "$*"; }
# One Node for the train's installs AND its gate (scripts/lib/pin-node.sh): a native
# module built under one major and loaded under another fails as a broken install.
# shellcheck source=lib/pin-node.sh
if [ -f "$ROOT/scripts/lib/pin-node.sh" ]; then . "$ROOT/scripts/lib/pin-node.sh"; pin_node "$ROOT"; fi

say "merge train: ${PRS[*]}"
# One train at a time: the train worktree is SHARED by every session on this clone
# (scripts/lib/train-lock.sh says why). Claimed BEFORE any fetch or checkout.
# shellcheck source=lib/train-lock.sh
. "$ROOT/scripts/lib/train-lock.sh"
# ADR 0974 — observe only (records what the broker would have done; waits for nothing).
# P2: registered BEFORE the train lock, so a train waiting for another train
# already makes the daemon yield (I11), as the daemon's `pgrep merge-train` did.
# shellcheck source=lib/broker-observe.sh
# (Guarded: a test fixture may copy this script without the helper.)
if [ -f "$ROOT/scripts/lib/broker-observe.sh" ]; then . "$ROOT/scripts/lib/broker-observe.sh"; broker_observe train gate "train ${PRS[*]}"; fi
claim_train_lock "$TRAIN_LOCK" "${PRS[*]}${OPENWOP_TRAIN_DIR:+ (train dir $TRAIN)}" || exit 3
# Machine-wide marker (scripts/lib/ci-claims.sh, 2026-10-26): from here to exit,
# peers in ANY repo on this machine can see this train, including its installs,
# which no suite detector matches. Guarded: a test fixture may copy this script alone.
if [ -f "$ROOT/scripts/lib/ci-claims.sh" ]; then . "$ROOT/scripts/lib/ci-claims.sh"; else ci_claim_publish() { :; }; fi
ci_claim_publish claimed "#${PRS[*]}"

# ── CE-17: a release freeze refuses the train BEFORE a 45-minute gate ────────
# `release-freeze.sh status` exits 3 while main is frozen. Someone else's freeze
# means this train cannot land until they thaw, so say so now; the holder's OWN
# train (OPENWOP_FREEZE_HOLDER) merges through the freeze further down.
freeze_holder() { bash "$ROOT/scripts/release-freeze.sh" status 2>/dev/null | sed -n 's/^FROZEN by \([^ ]*\).*/\1/p'; }
frc=0; FREEZE="$(bash "$ROOT/scripts/release-freeze.sh" status 2>&1)" || frc=$?   # 3 = frozen; `set -e` must not take it as a failure
if [ "$frc" -eq 3 ] && [ "$(freeze_holder)" != "${OPENWOP_FREEZE_HOLDER:-}" ]; then
  echo "merge-train: main is $FREEZE" >&2
  echo "             Not gating a train that cannot merge. Wait for the holder to thaw it." >&2
  exit 1
elif [ "$frc" -ne 0 ] && [ "$frc" -ne 3 ]; then
  echo "merge-train: could not read the release-freeze state ($FREEZE) — continuing; the merge step re-checks." >&2
fi
# Fetch only AFTER the freeze refusal: a train that cannot land needs no network,
# and the self-test that drives this against the real checkout must not move
# refs/remotes/origin/* mid-gate (ADR 0863 D9 shadow gate, 2026-11-02).
git -C "$ROOT" fetch -q origin

# ── every car must be an open PR against main ────────────────────────────────
HEADS=()
head_of_early() { local want="$1" e; for e in "${HEADS[@]}"; do [ "${e%%:*}" = "$want" ] && { echo "$e"; return 0; }; done; return 1; }
if [ -n "$GATE_REF" ]; then
  git -C "$ROOT" fetch -q origin
  ref_oid="$(git -C "$ROOT" rev-parse --verify -q "${GATE_REF}^{commit}")" || { echo "merge-train: --gate-ref: no commit '$GATE_REF'" >&2; exit 2; }
  HEADS+=("ref:probe:$ref_oid")
  echo "  probe  ${ref_oid:0:9}"
fi
for pr in "${PRS[@]}"; do
  [ -n "$GATE_REF" ] && break
  info="$(gh pr view "$pr" --json state,baseRefName,headRefName,headRefOid,isDraft --jq '[.state,.baseRefName,.headRefName,.headRefOid,(.isDraft|tostring)]|@tsv')"
  IFS=$'\t' read -r state base head oid draft <<< "$info"
  if [ "$state" != "OPEN" ]; then echo "merge-train: #$pr is $state, not OPEN" >&2; exit 1; fi
  if [ "$base" != "$TRAIN_BASE" ]; then echo "merge-train: #$pr targets '$base', not $TRAIN_BASE — retarget it first (do not stack)" >&2; exit 1; fi
  if [ "$draft" = "true" ]; then echo "merge-train: #$pr is a draft" >&2; exit 1; fi
  git -C "$ROOT" fetch -q origin "$head"
  if [ "$(git -C "$ROOT" rev-parse "origin/$head")" != "$oid" ]; then
    echo "merge-train: #$pr head moved while fetching ($head) — run again" >&2; exit 1
  fi
  # A caller that selected a PR at a known head (the drain, for a reviewed risky PR:
  # ADR 1230 D5) passes "<pr>:<sha> …"; a head that moved since is not trained.
  for want in $TRAIN_EXPECT_HEADS; do
    if [ "${want%%:*}" = "$pr" ] && [ "${want#*:}" != "$oid" ]; then
      echo "merge-train: #$pr head is $oid, not the expected ${want#*:} (OPENWOP_TRAIN_EXPECT_HEADS) — not training it" >&2; exit 1
    fi
  done
  HEADS+=("$pr:$head:$oid")
  echo "  #$pr  $head  ${oid:0:9}"
done

# ── a head that was already red is not re-gated ──────────────────────────────
RED_LEDGER="${OPENWOP_TRAIN_RED_LEDGER:-$COMMON/train-red-heads.tsv}"
red_known() {   # red_known <pr> <oid> — the ledger's time if this exact head was red < 24 h ago
  [ -r "$RED_LEDGER" ] || return 1
  local cutoff; cutoff="$(date -u -v-24H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)"
  awk -F'\t' -v p="$1" -v o="$2" -v c="$cutoff" '$1==p && $2==o && $3>=c {t=$3} END {if (t) {print t; exit 0} exit 1}' "$RED_LEDGER"
}
record_red() {  # record_red <pr> — remember this PR's gated head as red
  local entry oid; entry="$(head_of "$1")" || return 0; oid="${entry##*:}"
  printf '%s\t%s\t%s\n' "$1" "$oid" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$RED_LEDGER" 2>/dev/null || true
}
if [ -z "$GATE_REF" ] && [ "$TRAIN_RETRY_RED" != 1 ]; then
  KEEP=()
  for pr in "${PRS[@]}"; do
    entry="$(head_of_early "$pr")"; oid="${entry##*:}"
    if at="$(red_known "$pr" "$oid")"; then
      echo "  SKIP #$pr: head ${oid:0:9} was already red in a train at $at — push a fix (a new head), or OPENWOP_TRAIN_RETRY_RED=1"
    else
      KEEP+=("$pr")
    fi
  done
  if [ "${#KEEP[@]}" -eq 0 ]; then
    echo "merge-train: every PR's current head was already red in a train (see $RED_LEDGER). Nothing to gate." >&2
    exit 1
  fi
  PRS=("${KEEP[@]}")
fi

# ── only heads that already passed alone (OPENWOP_TRAIN_REQUIRE_READY=1) ──────
# scripts/train-ready.mjs classifies each exact head READY / RED / UNKNOWN from the
# Tracegate daemon's pre-gate verdicts and the red-heads ledger above. With the flag
# set, a non-READY PR is dropped with a SKIP line, so the train tests only the
# COMBINATION of PRs whose own tests already passed. READY covers the two vitest
# lanes only (train-ready.mjs says exactly what), so the train still runs the whole
# gate. Off by default. A selector that cannot answer refuses the train: with the
# flag set, gating unclassified heads would be the silent fallback it exists to stop.
if [ -z "$GATE_REF" ] && [ "${OPENWOP_TRAIN_REQUIRE_READY:-0}" = 1 ]; then
  heads_arg=""
  for pr in "${PRS[@]}"; do entry="$(head_of_early "$pr")"; heads_arg="${heads_arg:+$heads_arg,}$pr=${entry##*:}"; done
  if ! ready_tsv="$(OPENWOP_TRAIN_RED_LEDGER="$RED_LEDGER" node "$ROOT/scripts/train-ready.mjs" --heads "$heads_arg" --tsv)"; then
    echo "merge-train: OPENWOP_TRAIN_REQUIRE_READY=1 but scripts/train-ready.mjs could not classify the heads — not gating." >&2
    exit 1
  fi
  KEEP=()
  for pr in "${PRS[@]}"; do
    line="$(printf '%s\n' "$ready_tsv" | awk -F'\t' -v p="$pr" '$1==p {print; exit}')"
    cls="$(printf '%s' "$line" | cut -f2)"; why="$(printf '%s' "$line" | cut -f3-)"
    if [ "$cls" = READY ]; then
      echo "  READY #$pr: $why"; KEEP+=("$pr")
    else
      echo "  SKIP #$pr: not READY (${cls:-unclassified}: ${why:-no line from train-ready.mjs}) — OPENWOP_TRAIN_REQUIRE_READY=1"
    fi
  done
  if [ "${#KEEP[@]}" -eq 0 ]; then
    echo "merge-train: no PR's current head is READY (OPENWOP_TRAIN_REQUIRE_READY=1). Nothing to gate." >&2
    exit 1
  fi
  PRS=("${KEEP[@]}")
fi

# ── build the train ──────────────────────────────────────────────────────────
# build_train <pr>… — origin/main plus each listed PR head, merged in order.
# Sets BASE_OID and TRAIN_TREE. Returns 1 (after explaining) if a PR does not merge.
head_of() { local want="$1" e; for e in "${HEADS[@]}"; do [ "${e%%:*}" = "$want" ] && { echo "$e"; return 0; }; done; return 1; }
# ADR 1199 — the cars the TRAIN must land (gh pr merge cannot reproduce their
# tree), one "<pr>:<tree before the car>:<the car's last train commit>" each: a
# car the hook allocated versions for, or whose merge conflicts it resolved, or
# one whose clean merge GitHub would not reproduce (github_merges_alike).
ALLOC_HOOK="scripts/train-allocate-versions.sh"
ALLOCS=()
# Every car, in the same "<pr>:<tree before>:<last train commit>" form: a car
# GitHub refuses to merge although git merges it cleanly can still land by tree.
CARS=()
car_of() { local want="$1" e; for e in "${CARS[@]:-}"; do [ "${e%%:*}" = "$want" ] && { echo "$e"; return 0; }; done; return 1; }
alloc_of() { local want="$1" e; for e in "${ALLOCS[@]:-}"; do [ "${e%%:*}" = "$want" ] && { echo "$e"; return 0; }; done; return 1; }
has_alloc_hook() { [ "${OPENWOP_TRAIN_ALLOCATE:-on}" != off ] && [ -f "$TRAIN/$ALLOC_HOOK" ]; }
# github_merges_alike <car oid> — would GitHub's own merge of the car onto the
# train before it give the train's tree? The train merges in a worktree, where
# the repo's .gitattributes apply (merge=union, say); GitHub's server-side merge
# does not apply them, so a car that merged cleanly here can be refused there as
# conflicting, after a green gate, halfway through landing. That merge is redone
# here the way GitHub does it: in the repository with no worktree, where in-tree
# attributes are not read. A conflict, or another tree, means the car must land
# by tree, like an allocated one.
# bare_merge_tree <repo dir> <a> <b> — git's merge of a and b as GitHub makes it
# (no worktree attributes); prints the tree, fails on a conflict. Run from inside
# the git dir: git reads in-tree attributes by the current directory, even with
# --git-dir and core.bare (measured on git 2.39).
bare_merge_tree() {
  local common out
  common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)"
  out="$(cd "$common" && git --git-dir="$common" -c core.bare=true merge-tree --write-tree "$2" "$3" 2>/dev/null)" || return 1
  head -1 <<<"$out"
}
github_merges_alike() {
  local tree
  tree="$(bare_merge_tree "$TRAIN" "$(git -C "$TRAIN" rev-parse HEAD^1)" "$1")" || return 1
  [ "$tree" = "$(git -C "$TRAIN" rev-parse 'HEAD^{tree}')" ]
}
# resolve_merge <pr> <head> <oid> — the car's merge stopped on conflicts. The
# hook may resolve conflicts in files that are DERIVED (a version line, a
# digest, a lock its tools rewrite), and must leave any other conflict alone,
# exiting non-zero. Every conflict resolved: the merge is concluded. Returns 1
# (merge aborted) otherwise.
resolve_merge() {
  local pr="$1" head="$2" oid="$3" out
  has_alloc_hook || return 1
  if ! out="$(cd "$TRAIN" && OPENWOP_TRAIN_GATE=1 bash "$ALLOC_HOOK" resolve "$(git -C "$TRAIN" rev-parse HEAD)" "$oid" "$BASE_OID" 2>&1)" \
     || [ -n "$(git -C "$TRAIN" diff --name-only --diff-filter=U)" ]; then
    printf '%s\n' "$out" | sed 's/^/    /' >&2
    echo "merge-train: #$pr: $ALLOC_HOOK did not resolve every conflict (a conflict outside its derived files is the author's)." >&2
    return 1
  fi
  [ -z "$out" ] || printf '%s\n' "$out" | sed 's/^/    /'
  git -C "$TRAIN" add -u
  git -C "$TRAIN" commit -q -s --no-edit -m "train: #$pr ($head)" -m "Conflicts in derived files resolved by $ALLOC_HOOK (ADR 1199)." ${out:+-m "$out"}
  echo "  #$pr  merged with derived-file conflicts resolved by the hook"
}
# allocate_versions <pr> <head> <oid> [resolved] — run the repo's hook on the car
# just merged (HEAD of the train) and commit what it changed. Returns 1 on failure.
allocate_versions() {
  local pr="$1" head="$2" oid="$3" resolved="${4:-0}" before out
  before="$(git -C "$TRAIN" rev-parse 'HEAD^1')"
  if ! has_alloc_hook; then
    [ "$resolved" != 1 ] || ALLOCS+=("$pr:$(git -C "$TRAIN" rev-parse "$before^{tree}"):$(git -C "$TRAIN" rev-parse HEAD)")
    return 0
  fi
  if ! out="$(cd "$TRAIN" && OPENWOP_TRAIN_GATE=1 bash "$ALLOC_HOOK" allocate "$before" "$oid" "$BASE_OID" 2>&1)"; then
    printf '%s\n' "$out" | sed 's/^/    /' >&2
    echo "merge-train: #$pr: $ALLOC_HOOK could not allocate versions for it (output above). Nothing was gated." >&2
    git -C "$TRAIN" reset -q --hard HEAD
    return 1
  fi
  [ -z "$out" ] || printf '%s\n' "$out" | sed 's/^/    /'
  if [ -n "$(git -C "$TRAIN" ls-files --others --exclude-standard)" ]; then
    echo "merge-train: #$pr: $ALLOC_HOOK left untracked files; an allocation only edits tracked files:" >&2
    git -C "$TRAIN" ls-files --others --exclude-standard | sed 's/^/    /' >&2
    return 1
  fi
  git -C "$TRAIN" add -u
  if ! git -C "$TRAIN" diff --cached --quiet; then
    git -C "$TRAIN" commit -q -s -m "train: allocate versions for #$pr ($head)" ${out:+-m "$out"}
    echo "  #$pr  versions allocated in $(git -C "$TRAIN" rev-parse --short HEAD) ($(git -C "$TRAIN" diff --name-only HEAD^1 HEAD | wc -l | tr -d ' ') files)"
  elif [ "$resolved" != 1 ]; then
    return 0
  fi
  ALLOCS+=("$pr:$(git -C "$TRAIN" rev-parse "$before^{tree}"):$(git -C "$TRAIN" rev-parse HEAD)")
}
build_train() {
  git -C "$ROOT" fetch -q origin
  BASE_OID="$(git -C "$ROOT" rev-parse "$BASE_REF")"
  if [ ! -d "$TRAIN" ]; then
    say "creating the train worktree at $TRAIN"
    git -C "$ROOT" worktree add -q --detach "$TRAIN" "$BASE_REF"
  fi
  if [ -n "$(git -C "$TRAIN" status --porcelain)" ]; then
    echo "merge-train: $TRAIN has uncommitted changes — not touching it" >&2; exit 1
  fi
  git -C "$TRAIN" checkout -q --detach "$BASE_OID"
  ALLOCS=(); CARS=()
  local pr entry head oid merge_out merged resolved before
  for pr in "$@"; do
    entry="$(head_of "$pr")"
    IFS=: read -r pr head oid <<< "$entry"
    merged=1; resolved=0
    merge_out="$(git -C "$TRAIN" merge --no-ff --no-edit -m "train: #$pr ($head)" "$oid" 2>&1)" || merged=0
    # ADR 1199: conflicts the repo's hook can resolve (derived files only).
    if [ "$merged" = 0 ] && grep -qE 'CONFLICT|Automatic merge failed' <<<"$merge_out" && resolve_merge "$pr" "$head" "$oid"; then
      merged=1; resolved=1
    fi
    if [ "$merged" = 0 ]; then
      git -C "$TRAIN" merge --abort >/dev/null 2>&1 || true
      # Say what git said. A merge also fails for reasons that are not the PR's:
      # with no git identity it is "unable to auto-detect email address", which
      # this used to report as "does not merge cleanly ... Rebase it" (ADR 0863
      # D9 shadow 4, 2026-11-02). Rebase advice only when git reports a conflict.
      echo "merge-train: #$pr did not merge onto main plus the PRs before it (git said: $(tail -3 <<<"$merge_out" | tr '\n' ' '))" >&2
      if grep -qE 'CONFLICT|Automatic merge failed' <<<"$merge_out"; then
        echo "             Rebase it, or put it in a different train." >&2
      fi
      return 1
    fi
    # A clean merge that only the repo's own merge attributes made clean: GitHub
    # would refuse it, so the train lands it by tree (as a resolved car).
    if [ "$resolved" = 0 ] && ! github_merges_alike "$oid"; then
      resolved=1
      echo "  #$pr  merged cleanly only under the repo's .gitattributes; GitHub's merge would differ, so the train lands it by tree"
    fi
    before="$(git -C "$TRAIN" rev-parse 'HEAD^1^{tree}')"
    allocate_versions "$pr" "$head" "$oid" "$resolved" || return 1
    CARS+=("$pr:$before:$(git -C "$TRAIN" rev-parse HEAD)")
  done
  TRAIN_TREE="$(git -C "$TRAIN" rev-parse 'HEAD^{tree}')"
  say "train built on ${BASE_OID:0:9} — tree ${TRAIN_TREE:0:12} (#$*)"
  git -C "$TRAIN" --no-pager diff --stat "$BASE_OID" HEAD | tail -1
}
build_train "${PRS[@]}" || exit 1

if [ "$DRY_RUN" -eq 1 ]; then
  echo
  echo "dry run: the train merges cleanly. Nothing was gated or merged."
  exit 0
fi

# ── ADR 0991: the release bus (advisory; never blocks, never changes the exit) ──
# (Guarded: a test fixture may copy this script without the helper.)
if [ -f "$ROOT/scripts/lib/release-bus.sh" ]; then
  # shellcheck source=lib/release-bus.sh
  . "$ROOT/scripts/lib/release-bus.sh"
  release_bus warn-others --kinds gate,deploy
  BUS_PRS="$(IFS=,; echo "${PRS[*]}")"
  train_bus_end() {
    local rc="$1" merged="" red=""
    merged="$(IFS=,; echo "${MERGED[*]:-}")"; red="$(IFS=,; echo "${CULPRITS[*]:-}")"
    printf '{"kind":"gate","phase":"result","prs":"%s","exit":%s,"merged":"%s","red":"%s","base":"%s","tree":"%s","main":"%s","where":"%s","flaky":"%s","result":"%s"}' \
      "$BUS_PRS" "$rc" "$merged" "$red" "${BASE_OID:-}" "${TRAIN_TREE:-}" "$(git -C "$ROOT" rev-parse -q --verify "$BASE_REF" 2>/dev/null || true)" "${GATE_WHERE:-}" "${FLAKY_LANDED:-}" \
      "$([ "$rc" -eq 0 ] && { [ -n "${FLAKY_LANDED:-}" ] && echo GREEN-WITH-FLAKY || echo GREEN; } || { [ -n "$red" ] && echo "RED #${red//,/ #}" || echo "STOPPED rc=$rc"; })"
  }
  release_bus_hold "gate-$(hostname -s 2>/dev/null || hostname)-$$" gate train_bus_end --prs "$BUS_PRS" --base "$BASE_OID" --tree "$TRAIN_TREE"
  release_bus publish "{\"kind\":\"gate\",\"phase\":\"start\",\"prs\":\"$BUS_PRS\",\"base\":\"$BASE_OID\",\"tree\":\"$TRAIN_TREE\"}"
  # ADR 1253 P0 — share this machine's gate timing logs (as of the gates before
  # this one) so another machine can read the baseline. Detached and fail-open:
  # it never delays the train, and nothing reads its result.
  if [ -f "$ROOT/scripts/stage-times-share.mjs" ]; then ( node "$ROOT/scripts/stage-times-share.mjs" push >/dev/null 2>&1 & ) || true; fi
else
  release_bus() { return 0; }
fi
# ADR 1233 — the gate-machine pool's land guard (a no-op unless the pool's worker started this train).
if [ -f "$ROOT/scripts/lib/gate-pool-hook.sh" ]; then
  # shellcheck source=lib/gate-pool-hook.sh
  . "$ROOT/scripts/lib/gate-pool-hook.sh"
fi
# ADR 0863 D9 P6 — remote-first gate (off unless OPENWOP_REMOTE_GATE=1).
if [ -f "$ROOT/scripts/lib/remote-gate-train.sh" ]; then
  # shellcheck source=lib/remote-gate-train.sh
  . "$ROOT/scripts/lib/remote-gate-train.sh"
fi
if [ "${OPENWOP_REMOTE_GATE:-0}" = 1 ]; then
  # Tracegate's STALE checks run only in a FULL local lane, at least every 24 h. With
  # most gates remote, the local lanes can drift past that unnoticed: say so.
  for lane in backend frontend; do
    h="$(node --input-type=module -e "import('$ROOT/scripts/tracegate.mjs').then(m => console.log(Math.round(m.lastFullHours('$lane'))))" 2>/dev/null || echo "?")"
    if [ "$h" = "?" ] || [ "$h" = "Infinity" ] || [ "$h" -gt 24 ] 2>/dev/null; then
      echo "  WARN: local Tracegate $lane lane's last complete full run is ${h}h old (> 24 h) — its STALE checks have not run locally since; run a local gate or the daemon nightly."
    fi
  done
fi

# ── dependencies: install what is missing OR stale ───────────────────────────
# `node_modules` survives between trains, but building a train rewrites every
# lockfile it touches: the worktree is reset to main, then each PR is merged
# in. So a train that changes a lockfile leaves it NEWER than the install even
# when the install already matches it, and ci.sh's stale guard reds the whole
# gate before a single test runs. MEASURED 2026-10-03: the #4346 train (a suite
# pin bump) went red exactly so on a relaunch, after the first launch had
# installed for the same lockfile. So apply ci.sh's own rule here, and install
# when it would fail: lockfile newer than npm's install marker AND its content
# not the one ci.sh last stamped. A byte-identical rewrite still skips.
needs_install() {
  local d="$TRAIN/$1"
  [ -d "$d/node_modules" ] || return 0
  [ "$d/package-lock.json" -nt "$d/node_modules/.package-lock.json" ] || return 1
  [ "$(cat "$d/node_modules/.openwop-ci-lock-sha" 2>/dev/null)" != "$(shasum -a 256 "$d/package-lock.json" | cut -d' ' -f1)" ]
}
# deps_slot <cmd…> — run an install in the machine's heavy slot. Under a holder (the
# whole train launched through heavy.sh) heavy.sh runs it at once, so this changes
# nothing there. A train launched WITHOUT the slot, as the drain does for a train
# that gates on the remote VM first (ADR 0863 D9 P6), takes the slot only here and
# in the local gate (`npm run ci` re-execs under heavy.sh itself), so the Mac's slot
# is free while the VM gates. No heavy.sh in the repo, or OPENWOP_HEAVY_SLOT=off
# (heavy.sh's own switch): run it directly.
# train_slot <step> <cmd…> is the general form: the solo re-runs of failing files
# (isolate) go through it too, so no vitest of an unslotted train runs outside it.
train_slot() {
  local step="$1"; shift
  if [ -f "$ROOT/scripts/heavy.sh" ]; then
    bash "$ROOT/scripts/heavy.sh" --class train "${DRAIN_REPO_NAME:-train}-train:$step" -- "$@"
  else "$@"; fi
}
deps_slot() { train_slot deps "$@"; }
# deps_failed <rc> — heavy.sh exits 75 when it gave up waiting for the slot. That is
# the machine, not the PRs: stop the train and say so, rather than gate on a stale
# install and read ci.sh's stale-node_modules refusal as a red train. Any other
# failure returns its code unchanged, so the train behaves exactly as before.
deps_failed() {
  [ "$1" = 75 ] || return "$1"
  echo "merge-train: the heavy slot gave up waiting for an install (exit 75): the machine, not a PR. The train stops here; nothing more is gated or merged." >&2
  exit 75
}
ensure_deps() {
  ( cd "$TRAIN" 2>/dev/null || cd "$ROOT"; ci_claim_publish installing "#${PRS[*]}" )
  if needs_install backend/typescript; then
    say "installing backend dependencies in the train"
    # npm 10.9.8, never the local npm: npm >= 11.5 drops @azure/core-rest-pipeline
    # at install time (CLAUDE.md, ADR 0739).
    ( cd "$TRAIN/backend/typescript" && deps_slot npx -y npm@10.9.8 ci ) || deps_failed $?
  fi
  if needs_install frontend/react; then
    say "installing frontend dependencies in the train"
    ( cd "$TRAIN/frontend/react" && deps_slot npm ci ) || deps_failed $?
  fi
  # The root too, by the same rule. It used to install only when node_modules was
  # MISSING, so #5586's root devDependency (tracegate-ci) never reached a train
  # worktree that already had one, and a gate step needing it found it absent.
  # ci.sh stamps only the two workspaces, so the root's stamp is written here: a
  # byte-identical lockfile rewrite (every rebuild) must not reinstall.
  if [ -f "$TRAIN/package-lock.json" ] && needs_install .; then
    say "installing root dependencies in the train"
    if ( cd "$TRAIN" && deps_slot npm ci ); then
      shasum -a 256 "$TRAIN/package-lock.json" | cut -d' ' -f1 > "$TRAIN/node_modules/.openwop-ci-lock-sha"
    else deps_failed $?; fi
  fi
}

# ── gate + merge ─────────────────────────────────────────────────────────────
# gate_train — ONE configured gate, with evidence where the adopter uses Hyvemind.
# ADR 0863 D9 P6 — with OPENWOP_REMOTE_GATE=1 the FULL train gate is tried on the
# remote gate VM first (scripts/lib/remote-gate-train.sh): green passes, red is
# final, anything else (unreachable, disabled, busy, time bound, interrupted) gates
# locally exactly as before. Bisection halves stay local. Default OFF.
REMOTE_ELIGIBLE=1
REMOTE_RED=0
GATE_WHERE=""
GATE_STARTED=""
gate_train() {
  REMOTE_RED=0
  GATE_STARTED="$(date -u +%Y-%m-%dT%H:%M:%S)"
  if [ "${OPENWOP_REMOTE_GATE:-0}" = 1 ] && [ "$REMOTE_ELIGIBLE" = 1 ] && declare -F remote_gate_train >/dev/null; then
    local rrc=0; remote_gate_train || rrc=$?
    [ "$rrc" -eq 0 ] && return 0
    [ "$rrc" -eq 1 ] && { REMOTE_RED=1; return 1; }
  fi
  GATE_WHERE="local:$(hostname -s 2>/dev/null || hostname)"
  echo "  gate runs on: local ${GATE_WHERE#local:}"
  ensure_deps
  # ADR 1199: the gated tree is a train tree; a repo's version checks are strict here.
  export OPENWOP_TRAIN_GATE=1
  # This gate's PRs and a label, for its Tracegate red packets (the verdict's sibling rule).
  TRACEGATE_TRAIN_PRS="$(IFS=,; echo "$*")"; TRACEGATE_TRAIN="#$*"
  export TRACEGATE_TRAIN_PRS TRACEGATE_TRAIN
  say "gating the train (one npm run ci for $# PR(s): #$*)"
  ( cd "$TRAIN" 2>/dev/null || cd "$ROOT"; ci_claim_publish gating "#$*" )
  # The openwop Hyvemind preset runs npm run ci once. Record/check that actual
  # run here; wrapping the whole train would bind evidence to ROOT, not TRAIN.
  # A missing, partial, red or tree-invalid record must never reach merge_train.
  if [ -f "$TRAIN/hyvemind.json" ]; then
    ( cd "$TRAIN" && npx -y hyvemind@0.5.0 gate && npx -y hyvemind@0.5.0 evidence )
  else
    # The white-label bundle intentionally strips the steward's Hyvemind config
    # (ADR 0052). Adopters without their own config retain the same full CI gate.
    echo "  no adopter Hyvemind config; running npm run ci directly (no Hyvemind record)"
    ( cd "$TRAIN" && npm run ci )
  fi
}

# request_merge <pr> <head> — ask GitHub to merge the PR at exactly <head>; print
# what gh said. Its exit code is not the result (see the header): the caller
# reads the PR's state.
request_merge() {
  if [ "$OWN_FREEZE" -eq 1 ]; then
    bash "$ROOT/scripts/release-freeze.sh" merge "$1" --holder "$OPENWOP_FREEZE_HOLDER" --match-head-commit "$2" 2>&1 || true
  else
    gh pr merge "$1" --merge --match-head-commit "$2" 2>&1 || true
  fi
}
# land_plain <pr> <gated head> — land a car the train did not allocate for.
# GitHub can refuse a merge git makes cleanly: its `mergeable` verdict is
# computed asynchronously and, on 2026-12-10 (an adopter's train T12e, during
# a GitHub Pull Requests incident), it held "has merge conflicts" for minutes on
# two cars that git merges with no conflict. So a refusal is not taken as a
# conflict on GitHub's word: git redoes the merge of main and the gated head as
# GitHub would. A real conflict stops the train as before. A clean one is asked
# again, OPENWOP_TRAIN_MERGE_RETRIES times (default 3) OPENWOP_TRAIN_MERGE_RETRY_S
# seconds apart (default 30); still refused, the car lands by tree through
# land_allocated, whose push makes GitHub recompute, and whose checks (main's
# tree is the train's tree before the car; the head is the gated one) hold.
# A retry is only safe onto the main the train expects at this car (MAIN_AT, a
# COMMIT: NOW_OID for the first car, then the merge each landing made). A clean
# merge onto a main a peer moved since would land the car onto a tree nobody
# gated, and the final tree check would only notice after main was ungated. So
# after any refusal, a main that is not MAIN_AT stops the train, as a refusal
# did before. Commits, not trees: under ADR 1228 the train may sit on a main
# whose tree is not the gated before-tree. The check runs right after each
# refusal (no point waiting on a moved main), and AGAIN, after a fresh fetch,
# right before each retry request (after the sleep, when a peer may have landed)
# and right before the land-by-tree fallback. What remains is the moment between
# that fetch and GitHub acting on the request; GitHub's merge API has no base
# precondition to close it, and the final tree check reports it.
# main_unmoved <pr> <when> — fetch; 0 if origin/main is MAIN_AT, else say so, 1.
# A failed fetch is a stop, never a pass: every caller runs it under `||`, where
# bash ignores set -e, and a stale origin/main still reads as MAIN_AT. Fetches
# fail most during the GitHub incidents this retry path exists for.
main_unmoved() {
  local tip want="${MAIN_AT:-unknown}"
  git -C "$ROOT" fetch -q origin || { echo "merge-train: could not fetch origin to re-check main ($2); stopping, #$1 not merged. Earlier PRs in this train ARE merged." >&2; return 1; }
  tip="$(git -C "$ROOT" rev-parse "$BASE_REF")"
  [ -n "${MAIN_AT:-}" ] && [ "$tip" = "$MAIN_AT" ] && return 0
  echo "merge-train: #$1 was refused, and main moved since the train expected it (expected ${want:0:9}, now ${tip:0:9}; seen $2): landing it now would put it onto a tree nobody gated — stopping. #$1 is NOT merged; earlier PRs in this train ARE." >&2
  return 1
}
land_plain() {
  local pr="$1" expected="$2" said state tip car n=0
  local retries="${OPENWOP_TRAIN_MERGE_RETRIES:-3}" wait_s="${OPENWOP_TRAIN_MERGE_RETRY_S:-30}"
  while :; do
    if [ "$n" -gt 0 ]; then main_unmoved "$pr" "after the wait, before retry $n" || return 1; fi
    said="$(request_merge "$pr" "$expected")"
    state="$(gh pr view "$pr" --json state --jq .state)"
    [ "$state" != MERGED ] || return 0
    [ "$state" = OPEN ] || { echo "merge-train: #$pr is $state after merge — stopping. Earlier PRs in this train ARE merged.${said:+ GitHub said: $(tr '\n' ' ' <<<"$said")}" >&2; return 1; }
    git -C "$ROOT" fetch -q origin || { echo "merge-train: could not fetch origin to re-check main (right after the refusal); stopping, #$pr not merged. Earlier PRs in this train ARE merged." >&2; return 1; }
    tip="$(git -C "$ROOT" rev-parse "$BASE_REF")"
    if ! bare_merge_tree "$ROOT" "$tip" "$expected" >/dev/null; then
      echo "merge-train: #$pr is OPEN after merge, and git also finds a conflict between main (${tip:0:9}) and its gated head — stopping. Earlier PRs in this train ARE merged.${said:+ GitHub said: $(tr '\n' ' ' <<<"$said")}" >&2
      return 1
    fi
    if [ -z "${MAIN_AT:-}" ] || [ "$tip" != "$MAIN_AT" ]; then
      main_unmoved "$pr" "right after the refusal" || { [ -z "$said" ] || echo "             GitHub said: $(tr '\n' ' ' <<<"$said")" >&2; return 1; }
    fi
    n=$((n + 1))
    if [ "$n" -gt "$retries" ]; then break; fi
    echo "  #$pr  GitHub refused the merge (${said:+$(tr '\n' ' ' <<<"$said" | cut -c1-160)}), but git merges it cleanly onto main; asking again in ${wait_s}s ($n/$retries)"
    sleep "$wait_s"
  done
  main_unmoved "$pr" "before landing by tree" || return 1
  if ! car="$(car_of "$pr")"; then
    echo "merge-train: #$pr is still refused by GitHub and the train has no record of its gated tree — stopping. Earlier PRs in this train ARE merged." >&2
    return 1
  fi
  echo "  #$pr  still refused after $retries retries though git merges it cleanly; landing it by its gated tree"
  land_allocated "$pr" "$expected" "$car"
}
# land_allocated <pr> <gated head> <entry> — ADR 1199. Land a car the train
# allocated for or resolved. GitHub stays the only writer to main:
#   1. main's tree must be the train's tree before this car (else stop: something
#      landed that was not gated with it), and the car's head must be the gated one;
#   2. ONE commit is built on the car's head: parents the gated head and main's
#      tip (GitHub's "Update branch"), tree the gated tree after this car
#      (`git commit-tree`, the gated object itself, not a recomputation);
#   3. it is pushed to the PR branch WITHOUT force (git refuses it if the author
#      pushed since), and the head is re-read;
#   4. `gh pr merge --match-head-commit <new head>` lands it. main is an ancestor
#      of the new head, so the merge is conflict-free and its tree is the gated
#      tree; that is checked right after, before the next car.
# Returns 1, merging nothing more, on anything unexpected.
land_allocated() {
  local pr="$1" expected="$2" alloc="$3" before_tree commit tip state live branch u i
  IFS=: read -r _ before_tree commit <<< "$alloc"
  git -C "$ROOT" fetch -q origin || { echo "merge-train: could not fetch origin to check main before landing #$pr by tree; stopping, #$pr not merged. Earlier PRs in this train ARE merged." >&2; return 1; }
  tip="$(git -C "$ROOT" rev-parse "$BASE_REF")"
  if [ "$(git -C "$ROOT" rev-parse "$tip^{tree}")" != "$before_tree" ]; then
    echo "merge-train: main's tree before #$pr (${tip:0:9}) is not the train's tree before it. Not landing #$pr or anything after it." >&2
    echo "             Earlier PRs in this train ARE merged. Re-run the train for the rest." >&2
    return 1
  fi
  IFS=$'\t' read -r state live <<< "$(gh pr view "$pr" --json state,headRefOid --jq '[.state,.headRefOid]|@tsv')"
  if [ "$state" != OPEN ] || [ "$live" != "$expected" ]; then
    echo "merge-train: #$pr changed after gating (state ${state:-unreadable}, head ${live:-unreadable}; gated $expected). Not landing it." >&2
    return 1
  fi
  branch="$(head_of "$pr")"; branch="${branch#*:}"; branch="${branch%:*}"
  u="$(git -C "$ROOT" commit-tree "$commit^{tree}" -p "$expected" -p "$tip" \
    -m "Merge main into $branch, with the merge train's allocation (ADR 1199)" -m "$(git -C "$ROOT" log -1 --format=%B "$commit")")"
  if ! git -C "$ROOT" push -q origin "$u:refs/heads/$branch"; then
    echo "merge-train: the push of #$pr's allocation to $branch was refused (the author pushed since the check?). #$pr is NOT merged; earlier PRs in this train ARE." >&2
    return 1
  fi
  echo "  #$pr  $branch updated to $(git -C "$ROOT" rev-parse --short "$u"): its gated head plus main, tree = the gated tree after it"
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    live="$(gh pr view "$pr" --json headRefOid --jq .headRefOid)"
    [ "$live" = "$u" ] && break
    [ "$live" = "$expected" ] || { echo "merge-train: #$pr's head is $live after the push, neither the gated head nor the update. Not landing it." >&2; return 1; }
    sleep 2
  done
  [ "$live" = "$u" ] || { echo "merge-train: GitHub still shows #$pr at the gated head, not the pushed update ${u:0:9}. Not landing it." >&2; return 1; }
  if [ "$OWN_FREEZE" -eq 1 ]; then
    bash "$ROOT/scripts/release-freeze.sh" merge "$pr" --holder "$OPENWOP_FREEZE_HOLDER" --match-head-commit "$u" >/dev/null 2>&1 || true
  else
    gh pr merge "$pr" --merge --match-head-commit "$u" >/dev/null 2>&1 || true   # exit code is not the result — see header
  fi
  state="$(gh pr view "$pr" --json state --jq .state)"
  if [ "$state" != MERGED ]; then
    echo "merge-train: #$pr is $state after merge (its branch moved after the update?) — stopping. Earlier PRs in this train ARE merged." >&2
    return 1
  fi
  git -C "$ROOT" fetch -q origin || { echo "merge-train: #$pr merged, but origin could not be fetched to check main's tree. Stopping; treat main as unverified." >&2; return 1; }
  if [ "$(git -C "$ROOT" rev-parse "$BASE_REF^{tree}")" != "$(git -C "$ROOT" rev-parse "$commit^{tree}")" ]; then
    echo "merge-train: #$pr merged, but main's tree is NOT the gated tree after it (something else landed). Stopping; treat main as ungated." >&2
    return 1
  fi
}

# ── ADR 1228: a main moved only by docs-lane merges ─────────────────────────
# docs_moved_ok — 0 when main moved from BASE_OID to NOW_OID ONLY by changes the
# docs lane would carry, and this train provably cannot see them. Then sets
# DOCS_OVERLAY_TREE (the gated tree with those doc blobs from the new main) and
# DOCS_PATHS. Every condition must hold; any that cannot be checked fails it,
# and the caller falls back to the old rebuild-and-re-gate:
#   1. NOW descends from BASE, and EVERY first-parent commit between them, and
#      the net change, qualifies (scripts/lib/docs-lane.mjs qualify);
#   2. the train allocated nothing (ADR 1199 cars land by tree) and changed none
#      of those paths, and git's own merge of the train onto NOW is exactly the
#      overlay (what GitHub's merges will produce);
#   3. no test file of either lane can see them (docs-lane.mjs affected on the
#      overlay commit, against the train's ledger): the only files it may select
#      are history readers (opaque scope `always`), and they are RUN here;
#   4. the gate's static checks — check-adr-refs among them — and those history
#      readers are green on the overlay commit, in the train worktree.
# OPENWOP_TRAIN_DOCS_TOLERANCE=off restores the old behaviour. Self-test seams:
# OPENWOP_DOCSLANE_AFFECTED_CMD (as docs-lane.sh) and OPENWOP_DOCSLANE_GATE_CMD.
DOCS_WHY=""; DOCS_OVERLAY_TREE=""; DOCS_PATHS=""
docs_moved_ok() {
  DOCS_WHY=""; DOCS_OVERLAY_TREE=""; DOCS_PATHS=""
  local lane="$ROOT/scripts/lib/docs-lane.mjs" c q paths=() p blob idx head ov ovc mt aff list grc=0
  [ "${OPENWOP_TRAIN_DOCS_TOLERANCE:-on}" != off ] || { DOCS_WHY="OPENWOP_TRAIN_DOCS_TOLERANCE=off"; return 1; }
  [ -f "$lane" ] && [ -f "$ROOT/scripts/docs-lane.sh" ] || { DOCS_WHY="no docs-lane tooling in this checkout"; return 1; }
  command -v node >/dev/null 2>&1 || { DOCS_WHY="no node"; return 1; }
  [ "${#ALLOCS[@]}" -eq 0 ] || { DOCS_WHY="the train allocated versions (ADR 1199)"; return 1; }
  git -C "$ROOT" merge-base --is-ancestor "$BASE_OID" "$NOW_OID" || { DOCS_WHY="the new main does not descend from the train's base"; return 1; }
  for c in $(git -C "$ROOT" rev-list --first-parent "$BASE_OID..$NOW_OID"); do
    node "$lane" qualify --root "$ROOT" --base "$c^1" --head "$c" >/dev/null 2>&1 || { DOCS_WHY="main gained ${c:0:9}, which is not docs-only"; return 1; }
  done
  q="$(node "$lane" qualify --root "$ROOT" --base "$BASE_OID" --head "$NOW_OID" 2>/dev/null)" || { DOCS_WHY="main's net change is not docs-only"; return 1; }
  while IFS= read -r p; do [ -n "$p" ] && paths+=("$p"); done < <(node -e 'for (const p of JSON.parse(process.argv[1]).paths) console.log(p.path)' "$q")
  [ "${#paths[@]}" -gt 0 ] || { DOCS_WHY="no paths read from the qualification"; return 1; }
  DOCS_PATHS="${paths[*]}"
  head="${TRAIN_HEAD:-$(git -C "$TRAIN" rev-parse HEAD)}"
  [ -z "$(git -C "$ROOT" diff --name-only "$BASE_OID" "$head" -- "${paths[@]}")" ] || { DOCS_WHY="the train itself changes one of $DOCS_PATHS"; return 1; }
  idx="$(mktemp "${TMPDIR:-/tmp}/mt-docs-idx.XXXXXX")"
  GIT_INDEX_FILE="$idx" git -C "$ROOT" read-tree "$TRAIN_TREE"
  for p in "${paths[@]}"; do
    blob="$(git -C "$ROOT" rev-parse "$NOW_OID:$p")" || { rm -f "$idx"; DOCS_WHY="cannot read $p on the new main"; return 1; }
    GIT_INDEX_FILE="$idx" git -C "$ROOT" update-index --add --cacheinfo "100644,$blob,$p"
  done
  ov="$(GIT_INDEX_FILE="$idx" git -C "$ROOT" write-tree)"; rm -f "$idx"
  mt="$(git -C "$ROOT" merge-tree --write-tree "$NOW_OID" "$head" 2>/dev/null | head -1)" || mt=""
  [ "$mt" = "$ov" ] || { DOCS_WHY="git's merge of the train onto the new main (${mt:-conflict}) is not the gated tree plus the docs"; return 1; }
  ovc="$(git -C "$ROOT" -c user.email=train@localhost -c user.name=merge-train commit-tree "$ov" -p "$head" -p "$NOW_OID" -m "merge-train: gated tree + docs-lane merges (ADR 1228 check)")" || ovc=""
  [ -n "$ovc" ] || { DOCS_WHY="could not build the overlay commit"; return 1; }
  if [ -n "${OPENWOP_DOCSLANE_AFFECTED_CMD:-}" ]; then
    aff="$(bash -c "$OPENWOP_DOCSLANE_AFFECTED_CMD" _ "$TRAIN" "$head" "$ovc" 2>/dev/null)" || { DOCS_WHY="the ledger cannot answer which tests read $DOCS_PATHS"; return 1; }
  else
    aff="$(cd "$TRAIN" && node "$lane" affected --root "$TRAIN" --base "$head" --head "$ovc" 2>/dev/null)" || { DOCS_WHY="the ledger cannot answer which tests read $DOCS_PATHS ($(node -pe 'JSON.parse(process.argv[1]).why' "$aff" 2>/dev/null || echo error))"; return 1; }
  fi
  list="$(mktemp "${TMPDIR:-/tmp}/mt-docs-list.XXXXXX")"
  if ! node -e '
    const j = JSON.parse(process.argv[1]); const rows = []; const bad = [];
    for (const [lane, files] of Object.entries(j.run ?? {})) for (const f of files) {
      const r = (j.reasons ?? {})[f] ?? "";
      if (/^opaque subprocess reads always$/.test(r)) rows.push(lane + "\t" + f); else bad.push(f + " (" + r + ")");
    }
    if (bad.length) { console.error(bad.slice(0, 5).join("; ")); process.exit(1); }
    require("node:fs").writeFileSync(process.argv[2], rows.join("\n") + (rows.length ? "\n" : ""));' "$aff" "$list" 2>"$list.why"; then
    DOCS_WHY="a test of this train can see $DOCS_PATHS: $(cat "$list.why")"; rm -f "$list" "$list.why"; return 1
  fi
  rm -f "$list.why"
  # (Called under `||`, so errexit is off in here: every step is checked by hand.)
  git -C "$TRAIN" checkout -q --detach "$ovc" && [ "$(git -C "$TRAIN" rev-parse 'HEAD^{tree}')" = "$ov" ] \
    || { rm -f "$list"; git -C "$TRAIN" checkout -q --detach "$head" 2>/dev/null; DOCS_WHY="could not check out the overlay in $TRAIN"; return 1; }
  ( cd "$TRAIN" && bash "$ROOT/scripts/docs-lane.sh" --_gate "$TRAIN" "$list" ) || grc=$?
  git -C "$TRAIN" checkout -q --detach "$head" || { rm -f "$list"; DOCS_WHY="could not restore $TRAIN to the gated head"; return 1; }
  rm -f "$list"
  [ "$grc" -eq 0 ] || { DOCS_WHY="the static checks or a history reader are RED on the gated tree plus $DOCS_PATHS"; return 1; }
  # Still the main that was checked?
  git -C "$ROOT" fetch -q origin
  [ "$(git -C "$ROOT" rev-parse "$BASE_REF")" = "$NOW_OID" ] || { DOCS_WHY="main moved again during the docs check"; return 1; }
  DOCS_OVERLAY_TREE="$ov"
}

# merge_train <pr>… — merge in order, ONLY if main is still what the train was
# built on, then check main's tree IS the gated tree. Returns 2 if main moved
# (the caller may rebuild and re-gate); exits on anything else that is wrong.
merge_train() {
  # P6: a remote-green train merges only on its acceptance record (outside the
  # train worktree), naming this request, the train's commit and its tree.
  if [ "${GATE_WHERE#remote:}" != "$GATE_WHERE" ]; then
    remote_gate_check_accept || exit 1
  fi
  git -C "$ROOT" fetch -q origin
  NOW_OID="$(git -C "$ROOT" rev-parse "$BASE_REF")"
  EXPECT_TREE="$TRAIN_TREE"
  if [ "$NOW_OID" != "$BASE_OID" ]; then
    echo "merge-train: $BASE_REF moved during the gate (${BASE_OID:0:9} → ${NOW_OID:0:9})." >&2
    # ADR 1228: a main that moved ONLY by docs-lane merges no test of this train
    # can see lands without a re-gate, onto the gated tree plus those docs.
    if docs_moved_ok; then
      EXPECT_TREE="$DOCS_OVERLAY_TREE"
      say "main moved only by docs-only merges ($DOCS_PATHS) that no test of this train reads; the static checks are green on the gated tree plus those docs — landing without a re-gate"
      release_bus publish "{\"kind\":\"gate\",\"phase\":\"docs-tolerated\",\"prs\":\"$(IFS=,; echo "$*")\",\"base\":\"$BASE_OID\",\"main\":\"$NOW_OID\",\"tree\":\"$EXPECT_TREE\"}"
    else
      echo "             Not a docs-only move this train can absorb: $DOCS_WHY" >&2
      echo "             The tested tree is not the tree that would land. Nothing was merged." >&2
      return 2
    fi
  fi
  # A freeze may have been taken DURING the gate. Someone else's refuses; our own
  # is merged through (release-freeze.sh disables it for each merge and re-enables
  # it on any exit).
  frc=0; FREEZE="$(bash "$ROOT/scripts/release-freeze.sh" status 2>&1)" || frc=$?   # 3 = frozen; `set -e` must not take it as a failure
  OWN_FREEZE=0
  if [ "$frc" -eq 3 ]; then
    if [ "$(freeze_holder)" = "${OPENWOP_FREEZE_HOLDER:-}" ] && [ -n "${OPENWOP_FREEZE_HOLDER:-}" ]; then
      OWN_FREEZE=1
    else
      echo "merge-train: main was frozen during the gate — $FREEZE" >&2
      echo "             The train is green but NOT merged. Merge it after the thaw (the tree may need re-gating)." >&2
      exit 1
    fi
  fi
  # Recheck every car before requesting any merge. A green result belongs to
  # the recorded head, not a later push to the same PR. The API precondition
  # below also closes the race between this read and GitHub performing a merge.
  local pr state expected live_head
  for pr in "$@"; do
    expected="$(head_of "$pr")"; expected="${expected##*:}"
    IFS=$'\t' read -r state live_head <<< "$(gh pr view "$pr" --json state,headRefOid --jq '[.state,.headRefOid]|@tsv')"
    if [ "$state" != OPEN ] || [ "$live_head" != "$expected" ]; then
      echo "merge-train: #$pr changed after gating (state ${state:-unreadable}, head ${live_head:-unreadable}; gated $expected)." >&2
      echo "             No merges requested. Rebuild and gate the current PR heads." >&2
      exit 1
    fi
  done
  # ADR 1233 — a pool job lands only with the pool's ONE land token (fails closed).
  if declare -F gate_pool_land_guard >/dev/null; then gate_pool_land_guard "$TRAIN_TREE" || exit 1; fi
  local alloc
  # ADR 1232 D3: heavy.sh must not stop a train at its max hold mid-merge.
  [ -z "${OPENWOP_HEAVY_PHASE_FILE:-}" ] || echo merging > "$OPENWOP_HEAVY_PHASE_FILE" 2>/dev/null || true
  # MAIN_AT: the main COMMIT the train expects before the next car (land_plain
  # retries only onto it). It starts at the main the train checked above, and
  # advances to each landing's merge commit only when that commit's first parent
  # is MAIN_AT, i.e. nothing else landed in between; otherwise it is cleared, and
  # any later refusal stops the train.
  MAIN_AT="$NOW_OID"
  local landed
  for pr in "$@"; do
    expected="$(head_of "$pr")"; expected="${expected##*:}"
    say "merging #$pr"
    if alloc="$(alloc_of "$pr")"; then
      land_allocated "$pr" "$expected" "$alloc" || exit 1
    else
      land_plain "$pr" "$expected" || exit 1
    fi
    git -C "$ROOT" fetch -q origin
    landed="$(git -C "$ROOT" rev-parse "$BASE_REF")"
    if [ -n "$MAIN_AT" ] && [ "$(git -C "$ROOT" rev-parse -q --verify "$landed^1" 2>/dev/null)" = "$MAIN_AT" ]; then
      MAIN_AT="$landed"
    else
      MAIN_AT=""
    fi
  done
  [ -z "${OPENWOP_HEAVY_PHASE_FILE:-}" ] || : > "$OPENWOP_HEAVY_PHASE_FILE" 2>/dev/null || true
  git -C "$ROOT" fetch -q origin
  LANDED_TREE="$(git -C "$ROOT" rev-parse "$BASE_REF^{tree}")"
  if [ "$LANDED_TREE" = "$EXPECT_TREE" ]; then
    if [ "$EXPECT_TREE" = "$TRAIN_TREE" ]; then
      say "merged $# PR(s); main is $(git -C "$ROOT" rev-parse --short "$BASE_REF") and its tree is the tree that was gated"
    else
      say "merged $# PR(s); main is $(git -C "$ROOT" rev-parse --short "$BASE_REF") and its tree is the gated tree plus the docs-only merges ($DOCS_PATHS)"
    fi
  else
    echo "merge-train: merged, but main's tree (${LANDED_TREE:0:12}) is NOT the expected tree (${EXPECT_TREE:0:12}; gated ${TRAIN_TREE:0:12})." >&2
    echo "             Something else landed between the check and the merges. Treat main as ungated." >&2
    exit 1
  fi
}

# ── a red that is not a PR ───────────────────────────────────────────────────
# red_files <since> <head> — the repo-relative test files that THIS gate's red
# packets name: written since <since> for the train's own commit (a peer's run
# in another worktree of this clone writes to the same ledger).
red_files() {
  if [ -n "${OPENWOP_TRAIN_RED_FILES_CMD:-}" ]; then bash -c "$OPENWOP_TRAIN_RED_FILES_CMD" _ "$1"; return 0; fi
  ( cd "$ROOT" && node --input-type=module -e "
    const since = process.argv[1], head = (process.argv[2] || '').slice(0, 12);
    process.env.TRACEGATE_ROOT = process.cwd();
    const { execFileSync } = await import('node:child_process');
    const list = execFileSync('node', ['scripts/tracegate.mjs', 'red', 'list', '--n', '20'], { encoding: 'utf8' });
    const files = new Set();
    for (const line of list.split('\n')) {
      const m = line.match(/^\S?\s*(\S+Z)\s+(\S+)\s+failed/); if (!m || m[1] < since || !head || !m[2].includes('-' + head + '-')) continue;
      try { for (const f of JSON.parse(execFileSync('node', ['scripts/tracegate.mjs', 'red', 'show', m[2]], { encoding: 'utf8' })).failed ?? []) if (f.file) files.add(f.file); } catch {}
    }
    console.log([...files].join('\n'));
  " "$1" "$2" 2>/dev/null ) || true
}
# isolate <file> — run one test file alone on the train tree; 0 = it passed.
isolate() {
  local f="$1"
  if [ -n "${OPENWOP_TRAIN_ISOLATE_CMD:-}" ]; then ( cd "$TRAIN" && train_slot isolate bash -c "$OPENWOP_TRAIN_ISOLATE_CMD" _ "$f" ); return; fi
  local d
  case "$f" in
    backend/typescript/*) d=backend/typescript ;;
    frontend/react/*) d=frontend/react ;;
    *) return 2 ;;   # not a vitest file this can run alone: cannot classify
  esac
  ( cd "$TRAIN/$d" && train_slot isolate node node_modules/vitest/vitest.mjs run "${f#"$d"/}" >/dev/null 2>&1 )
}
# classify_red — what kind of red this gate was (ADR 1229 D1), from its red
# packets (scripts/lib/train-flaky.mjs) and the train's own solo re-run of each
# failing file. Sets RED_CLASS, RED_WHY, NOT_A_PR_FILES and RED_CLASS_JSON:
#   off        OPENWOP_TRAIN_FLAKE_CHECK=0: bisect as before
#   none       no failing file could be read (a static check, a killed gate)
#   real       a failing file fails alone (or cannot run alone)
#   assertion  a wrong value: real, never retried as a flake
#   critical   passes alone, but a file is in a critical area: never retried
#   unknown    passes alone, not provably timeout/load (the pre-1229 not-a-PR path)
#   flaky      passes alone, timeout/load only, no critical file, backend only
NOT_A_PR_FILES=""
RED_CLASS=""; RED_WHY=""; RED_CLASS_JSON=""
classify_red() {
  NOT_A_PR_FILES=""; RED_CLASS=none; RED_WHY="no failing files readable from the red packets"; RED_CLASS_JSON=""
  [ "${OPENWOP_TRAIN_FLAKE_CHECK:-1}" = 1 ] || { RED_CLASS=off; RED_WHY="OPENWOP_TRAIN_FLAKE_CHECK=0"; return 0; }
  [ -n "$GATE_STARTED" ] || return 0
  local files f head cls="" why="" tool="$ROOT/scripts/lib/train-flaky.mjs"
  head="$(git -C "$TRAIN" rev-parse HEAD 2>/dev/null)"
  if [ -z "${OPENWOP_TRAIN_RED_FILES_CMD:-}" ] && on1229 OPENWOP_TRAIN_FLAKY && [ -f "$tool" ]; then
    RED_CLASS_JSON="$(mktemp "${TMPDIR:-/tmp}/mt-red-class.XXXXXX")"
    node "$tool" classify --root "$ROOT" --src "$TRAIN" --diff-base "$BASE_OID" --since "$GATE_STARTED" --head "$head" > "$RED_CLASS_JSON" 2>/dev/null \
      || echo '{"class":"none","why":"the classifier failed","files":[]}' > "$RED_CLASS_JSON"
    files="$(node -e 'for (const f of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).files ?? []) console.log(f.file)' "$RED_CLASS_JSON" 2>/dev/null || true)"
    IFS=$'\t' read -r cls why < <(node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(j.class + "\t" + String(j.why ?? "").replace(/\s+/g, " ") + "\n")' "$RED_CLASS_JSON" 2>/dev/null || printf 'none\t\n')
  else
    files="$(red_files "$GATE_STARTED" "$head")"
    cls=unknown; why="every failing file passes alone (not classed: no packet text)"
  fi
  [ -n "$files" ] || { echo "  red: no failing files readable from the red packets"; return 0; }
  # ADR 1253 D6: one parseable line, so a drain that sees this train leave its whole
  # batch open can name the failing files and the open PRs that touch them.
  echo "merge-train: failing files: $(printf '%s\n' "$files" | grep . | tr '\n' ' ' | sed 's/ *$//')"
  if [ "$cls" = assertion ]; then
    RED_CLASS=assertion; RED_WHY="$why"; echo "  red: $why — a real red, not re-run as a flake"; return 0
  fi
  say "train RED — re-running each failing file ALONE on the train tree before bisecting"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if isolate "$f"; then echo "  passes alone: $f"; else
      echo "  fails alone (or cannot run alone): $f — treating it as a real red, bisecting"
      RED_CLASS=real; RED_WHY="$f fails alone"; return 0
    fi
  done <<< "$files"
  NOT_A_PR_FILES="$(printf '%s' "$files" | tr '\n' ' ')"
  case "$cls" in critical|flaky) RED_CLASS="$cls" ;; *) RED_CLASS=unknown ;; esac
  RED_WHY="${why:-every failing file passes alone}"
  echo "  red class: $RED_CLASS — $RED_WHY"
}

# flaky_regate <tries> <pr>… — ADR 1229 D1: gate the SAME tree once more, with
# the flaky files moved into ci.sh's one-worker serial lane, so every lane runs
# and every file runs in the gate. A green result lands as GREEN-WITH-FLAKY.
FLAKY_TREE=""; FLAKY_JSON=""; FLAKY_FILES=""; FLAKY_LANDED=""; FLAKY_CARRIED=""
flaky_regate() {
  local tries="$1" list f; shift
  list="$(mktemp "${TMPDIR:-/tmp}/mt-flaky-serial.XXXXXX")"
  for f in $NOT_A_PR_FILES; do printf '%s\n' "${f#backend/typescript/}" >> "$list"; done
  FLAKY_JSON="$RED_CLASS_JSON"; FLAKY_FILES="${NOT_A_PR_FILES% }"
  say "FLAKY red (ADR 1229): ${RED_WHY} — every one passes alone; re-gating the SAME tree once with them in the serial lane"
  release_bus publish "{\"kind\":\"gate\",\"phase\":\"flaky-regate\",\"prs\":\"$(IFS=,; echo "$*")\",\"tree\":\"$TRAIN_TREE\",\"files\":\"${NOT_A_PR_FILES% }\"}"
  # The list reaches THIS gate only: a later gate (a rebuilt tree, a bisect
  # half) is an ordinary gate again.
  local grc=0
  export OPENWOP_CI_EXTRA_SERIAL_LIST="$list"
  gate_train "$@" || grc=$?
  unset OPENWOP_CI_EXTRA_SERIAL_LIST
  TRAIN_HEAD="$(git -C "$TRAIN" rev-parse HEAD)"
  [ "$grc" -ne 0 ] || FLAKY_TREE="$TRAIN_TREE"
  settle "$grc" "$tries" "$@"
}
# record_flaky <pr>… — the train just landed FLAKY_TREE on a gate that ran the
# flaky files in the serial lane.
record_flaky() {
  FLAKY_LANDED="${FLAKY_LANDED:+$FLAKY_LANDED }$FLAKY_FILES"
  [ -n "$FLAKY_JSON" ] && [ -f "$ROOT/scripts/lib/train-flaky.mjs" ] \
    && node "$ROOT/scripts/lib/train-flaky.mjs" record --root "$ROOT" --class-json "$FLAKY_JSON" --tree "$FLAKY_TREE" --train "$TRACEGATE_TRAIN_ID" --prs "$(IFS=,; echo "$*")" >/dev/null 2>&1 \
    || echo "  (could not write the FLAKY record; the landing stands, and the bus event below still says FLAKY)" >&2
  release_bus publish "{\"kind\":\"gate\",\"phase\":\"flaky-landed\",\"prs\":\"$(IFS=,; echo "$*")\",\"tree\":\"$FLAKY_TREE\",\"landedTree\":\"$TRAIN_TREE\",\"files\":\"$FLAKY_FILES\",\"result\":\"GREEN-WITH-FLAKY\"}"
  if [ "$FLAKY_TREE" = "$TRAIN_TREE" ]; then
    say "GREEN-WITH-FLAKY: #$* landed on a re-gate of the same tree; flaky: $FLAKY_FILES (recorded in train-flaky.tsv, the Tracegate triage log and the bus)"
  else
    say "GREEN-WITH-FLAKY: #$* landed on a rebuilt tree ${TRAIN_TREE:0:12} that passed its own gate; flaky at ${FLAKY_TREE:0:12}: $FLAKY_FILES (recorded in train-flaky.tsv, the Tracegate triage log and the bus)"
  fi
}

# ── the bisect verdict (tracegate-ci 720b219, 2026-12-01) ────────────────────
# Every red sub-gate asks Tracegate, before anything is bisected or blamed,
# whether bisecting CAN find a PR (`tracegate.mjs red verdict --head <gated
# commit> --train <id> --json`). The gate's red packets carry the answer: each
# failing file re-run alone and classed, the machine at failure, and this train's
# id and PRs (TRACEGATE_TRAIN_ID / TRACEGATE_TRAIN_PRS, exported into every gate).
#   bisect                      a file fails alone (or nothing is known): as before
#   do-not-bisect:load          every failing file passes alone, on a contended machine
#   do-not-bisect:environment   two halves of this train with no PR in common are red
#                               on the SAME files: main or the environment, not a PR
# On do-not-bisect the train STOPS: it merges nothing more, names no culprit,
# records no head in train-red-heads.tsv and exits 1. MEASURED 2026-12-01: an
# 8-PR train red in every half on one test, because the launcher's environment
# leaked into the gate; a casavoga train held the heavy slot ~5 h bisecting load.
# OPENWOP_TRAIN_VERDICT_CMD overrides the call (the self-test; it gets the gated
# commit, the train id and the PRs, and prints the verdict JSON). No verdict that
# can be read means `bisect`: this can only stop a bisect, never start a merge.
TRACEGATE_VERDICT_DONE=""
STOP_VERDICT=""
STOP_REASON=""
STOP_PRS=()
TRAIN_HEAD=""
train_verdict() {   # train_verdict <gated commit> → VERDICT, VERDICT_REASON
  local out="" parsed
  VERDICT=bisect; VERDICT_REASON="no readable verdict; bisecting as before"
  if [ -n "${OPENWOP_TRAIN_VERDICT_CMD:-}" ]; then
    out="$(bash -c "$OPENWOP_TRAIN_VERDICT_CMD" _ "$1" "$TRACEGATE_TRAIN_ID" "${TRACEGATE_TRAIN_PRS:-}" 2>/dev/null)" || out=""
  elif [ -f "$ROOT/scripts/tracegate.mjs" ]; then
    out="$(cd "$ROOT" && node scripts/tracegate.mjs red verdict --head "$1" --train "$TRACEGATE_TRAIN_ID" --json 2>/dev/null)" || out=""
  fi
  [ -n "$out" ] || return 0
  parsed="$(printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const v = JSON.parse(s);
        if (!["bisect", "do-not-bisect:load", "do-not-bisect:environment"].includes(v.verdict)) process.exit(1);
        process.stdout.write(v.verdict + "\t" + String(v.reason ?? "").replace(/\s+/g, " "));
      } catch { process.exit(1); }
    });' 2>/dev/null)" || return 0
  VERDICT="${parsed%%$'\t'*}"; VERDICT_REASON="${parsed#*$'\t'}"
}
# ADR 1253 D3 / P4, ADVISORY: which car does the red point at, from what the
# failing tests loaded (scripts/train-blame.mjs)? It prints one line and logs the
# prediction; blame_settle logs what the bisect then left open, so the two can be
# scored (`node scripts/train-blame.mjs score`). It decides NOTHING: the train
# bisects exactly as before, and every failure here is swallowed.
# OPENWOP_TRAIN_BLAME=off skips it.
BLAME_ASKED=""
BLAME_KEY="$TRACEGATE_TRAIN_ID"   # one key per batch when a train runs several (…-b<n>), so each batch is scored
BLAME_VOID=""   # set when a bisect half did not build: it was never gated, so the bisect has no full answer
blame_note() {   # blame_note <gated commit> <pr>…
  local h="$1" pr entry cars=""; shift
  [ "${OPENWOP_TRAIN_BLAME:-on}" != off ] && [ -f "$ROOT/scripts/train-blame.mjs" ] || return 0
  for pr in "$@"; do entry="$(head_of "$pr" 2>/dev/null)" || continue; cars="${cars:+$cars,}$pr=${entry##*:}"; done
  [ -n "$cars" ] || return 0
  ( cd "$ROOT" && node scripts/train-blame.mjs predict --head "$h" --base "$BASE_OID" --train "$BLAME_KEY" --cars "$cars" --since "${GATE_STARTED:-}" 2>/dev/null | sed 's/^/  /' ) || true
  BLAME_ASKED=1
}
blame_settle() {   # blame_settle [--batch <culprit>…] — the bisect is over: log the cars it left open (none = no culprit found)
  [ -n "$BLAME_ASKED" ] && [ -f "$ROOT/scripts/train-blame.mjs" ] || return 0
  local c; if [ "${1:-}" = --batch ]; then shift; c="$(IFS=,; echo "$*")"; else c="$(IFS=,; echo "${CULPRITS[*]:-}")"; fi
  ( cd "$ROOT" && node scripts/train-blame.mjs actual --train "$BLAME_KEY" --culprits "$c" >/dev/null 2>&1 ) || true
}
verdict_stops() {   # verdict_stops <gated commit> <pr>… — 0, and the train stops, on do-not-bisect
  local h="$1"; shift
  [ -z "$GATE_REF" ] || return 1
  [ "$h" != "$TRACEGATE_VERDICT_DONE" ] || return 1   # already asked: it said bisect
  train_verdict "$h"
  echo "  red verdict for #$* at ${h:0:9} (train $TRACEGATE_TRAIN_ID): $VERDICT — $VERDICT_REASON"
  blame_note "$h" "$@"
  case "$VERDICT" in
    do-not-bisect:*) ;;
    *) TRACEGATE_VERDICT_DONE="$h"; return 1 ;;
  esac
  STOP_VERDICT="$VERDICT"; STOP_REASON="$VERDICT_REASON"; STOP_PRS=("$@")
  release_bus publish "{\"kind\":\"gate\",\"phase\":\"do-not-bisect\",\"prs\":\"$(IFS=,; echo "$*")\",\"verdict\":\"$VERDICT\"}"
  return 0
}

# A gated half's train, kept while its sibling gates (both halves are gated
# before either is acted on, so the sibling rule above can see both).
save_state() { printf '%s|%s|%s|%s|%s|%s' "$BASE_OID" "$TRAIN_TREE" "$(git -C "$TRAIN" rev-parse HEAD)" "$GATE_STARTED" "${ALLOCS[*]:-}" "${CARS[*]:-}"; }
restore_state() {
  local allocs cars
  IFS='|' read -r BASE_OID TRAIN_TREE TRAIN_HEAD GATE_STARTED allocs cars <<< "$1"
  ALLOCS=(); [ -z "$allocs" ] || read -r -a ALLOCS <<< "$allocs"
  CARS=(); [ -z "$cars" ] || read -r -a CARS <<< "$cars"
  git -C "$TRAIN" checkout -q --detach "$TRAIN_HEAD"
}

# ride <pr>… — the train for these PRs is built: gate it, then settle it.
# settle <gate rc> <tries> <pr>… — on red: classify (ADR 1229 D1), then the
# flaky re-gate, the not-a-PR re-gate, the retry before a bisect, the verdict,
# bisect or blame; on green: merge, and on a moved main rebuild and re-gate up
# to $RETRIES times (a delta re-gate when train-delta.mjs allows it). Appends
# red PRs to CULPRITS. Does nothing once the train has stopped.
CULPRITS=()
MERGED=()
CONFLICTED=()
NOT_A_PR=()
NOT_A_PR_WHY=""
FLAKE_REGATED=0
RED_RETRIED=0
ride() {
  [ -z "$STOP_VERDICT" ] || return 0
  local grc=0
  gate_train "$@" || grc=$?
  TRAIN_HEAD="$(git -C "$TRAIN" rev-parse HEAD)"
  settle "$grc" 0 "$@"
}
regate() {   # regate <tries> <pr>… — gate the train as it stands again, then settle
  local tries="$1" grc=0; shift
  gate_train "$@" || grc=$?
  TRAIN_HEAD="$(git -C "$TRAIN" rev-parse HEAD)"
  settle "$grc" "$tries" "$@"
}
# not_a_pr_stop <why> <pr>… — leave these PRs open, blaming none of them.
not_a_pr_stop() {
  local why="$1"; shift
  NOT_A_PR+=("$@"); NOT_A_PR_WHY="${NOT_A_PR_FILES% }"
  echo "merge-train: $why (${NOT_A_PR_WHY}). That is the suite or the machine, not #$*: not bisecting." >&2
}
# blame <pr>… — a red that is the PRs': bisect it, or name the one PR.
blame() {
  verdict_stops "$TRAIN_HEAD" "$@" && return 0
  if [ "$BISECT" -eq 1 ] && [ "$#" -gt 1 ]; then
    bisect_halves "$@"
    return 0
  fi
  CULPRITS+=("$@")
  [ "$#" -eq 1 ] && [ -z "$GATE_REF" ] && record_red "$1"
  echo "merge-train: the train is RED for #$*. Nothing of it was merged." >&2
  return 0
}
settle() {
  local grc="$1" tries="$2" rc; shift 2
  [ -z "$STOP_VERDICT" ] || return 0
  if [ "$grc" -ne 0 ]; then
    # P6: a REMOTE red is final for the train. Bisecting it would re-gate every
    # half locally and could merge what the remote gate failed: a local second
    # chance, which the remote-first rule forbids.
    if [ "$REMOTE_RED" = 1 ]; then
      CULPRITS+=("$@")
      echo "merge-train: the train is RED on the remote gate for #$*. Nothing of it was merged." >&2
      echo "             To find the culprit, re-run with OPENWOP_REMOTE_GATE=0 (a local, bisecting train)." >&2
      return 0
    fi
    classify_red
    case "$RED_CLASS" in
      flaky)
        # (A --gate-ref probe merges nothing, so it takes the older path below.)
        if [ "$FLAKE_REGATED" -eq 0 ] && [ -z "$GATE_REF" ]; then
          FLAKE_REGATED=1; flaky_regate "$tries" "$@"; return 0
        fi
        if [ "$FLAKE_REGATED" -ne 0 ]; then not_a_pr_stop "RED again after a re-gate, on tests that pass alone" "$@"; return 0; fi
        FLAKE_REGATED=1
        say "NOT A PR red (every failing file passes alone: ${NOT_A_PR_FILES% }) — re-gating the same train once instead of bisecting"
        regate "$tries" "$@"
        return 0 ;;
      unknown)
        # The pre-ADR-1229 not-a-PR path: every failing file passes alone, but
        # nothing shows the failure was only timing or load. One identical re-gate.
        if [ "$FLAKE_REGATED" -eq 0 ]; then
          FLAKE_REGATED=1
          say "NOT A PR red (every failing file passes alone: ${NOT_A_PR_FILES% }) — re-gating the same train once instead of bisecting"
          release_bus publish "{\"kind\":\"gate\",\"phase\":\"regate-not-a-pr\",\"prs\":\"$(IFS=,; echo "$*")\",\"files\":\"${NOT_A_PR_FILES% }\"}"
          regate "$tries" "$@"
          return 0
        fi
        not_a_pr_stop "RED twice on tests that pass alone" "$@"; return 0 ;;
      critical)
        # A critical-area test never passes on a retry: no re-gate, no landing.
        # It passed alone, so bisecting would find no PR; stop, blame none.
        not_a_pr_stop "RED in a critical area, which is never retried — ${RED_WHY}" "$@"; return 0 ;;
      none)
        # Nothing names a test file (a static check, a gate that was killed): the
        # one red worth a blind retry before a bisect (ADR 1229 D2).
        verdict_stops "$TRAIN_HEAD" "$@" && return 0
        if [ "$RED_RETRIED" -eq 0 ] && [ -z "$GATE_REF" ] && on1229 OPENWOP_TRAIN_RETRY_BEFORE_BISECT; then
          RED_RETRIED=1
          say "train RED with no failing test file named — re-gating the same train once before bisecting (ADR 1229)"
          release_bus publish "{\"kind\":\"gate\",\"phase\":\"retry-before-bisect\",\"prs\":\"$(IFS=,; echo "$*")\"}"
          regate "$tries" "$@"
          return 0
        fi ;;
    esac
    # real | assertion | off | none after its retry: the PRs' red.
    blame "$@"
    return 0
  fi
  if [ -n "$GATE_REF" ]; then
    echo; echo "probe GREEN: $BASE_REF ${BASE_OID:0:9} + ${GATE_REF} (tree ${TRAIN_TREE:0:12})"
    MERGED+=("$@"); return 0
  fi
  if [ "$DO_MERGE" -eq 0 ]; then
    echo
    echo "train green (tree ${TRAIN_TREE:0:12}). --no-merge: merge #$* in this order while main is still ${BASE_OID:0:9}."
    [ "${#ALLOCS[@]}" -eq 0 ] || echo "  but the train allocated versions (ADR 1199): a plain gh pr merge cannot land those. Re-run without --no-merge."
    MERGED+=("$@")
    return 0
  fi
  rc=0; merge_train "$@" || rc=$?
  if [ "$rc" -eq 0 ]; then
    MERGED+=("$@")
    # Landed the tree that went green only with the flaky files in the serial
    # lane: FLAKY, never a plain pass.
    # FLAKY_CARRIED (review lane, 2026-12-03): main moved after the flaky re-gate
    # went green, so the train was rebuilt and its new tree passed a gate of its
    # own. The flaky verdict still describes this landing; it is carried, never
    # dropped into a plain GREEN.
    if [ -n "$FLAKY_TREE" ] && { [ "$FLAKY_TREE" = "$TRAIN_TREE" ] || [ -n "$FLAKY_CARRIED" ]; }; then record_flaky "$@"; FLAKY_TREE=""; FLAKY_CARRIED=""; fi
    return 0
  fi
  if [ "$rc" -eq 2 ] && [ "$tries" -lt "$RETRIES" ]; then
    tries=$((tries + 1))
    local old_head="$TRAIN_HEAD" old_where="$GATE_WHERE" denv="" dj v
    say "main moved — rebuilding the train on the new main and re-gating (retry $tries of $RETRIES)"
    if [ -n "$FLAKY_TREE" ]; then
      FLAKY_CARRIED="$FLAKY_TREE"
      say "  the FLAKY verdict of tree ${FLAKY_TREE:0:12} is carried to the rebuilt train; it lands GREEN-WITH-FLAKY only if the rebuilt tree passes its own gate"
    fi
    build_train "$@" || { CULPRITS+=("$@"); return 0; }
    release_bus publish "{\"kind\":\"gate\",\"phase\":\"rebuild\",\"prs\":\"$(IFS=,; echo "$*")\",\"base\":\"$BASE_OID\",\"tree\":\"$TRAIN_TREE\"}"
    # ADR 1229 D3: a delta re-gate after a LOCAL green (its footprints are fresh).
    if on1229 OPENWOP_TRAIN_DELTA_REGATE && [ "${old_where#local:}" != "$old_where" ] && [ "${OPENWOP_REMOTE_GATE:-0}" != 1 ] \
       && [ -f "$ROOT/scripts/lib/train-delta.mjs" ]; then
      dj="$(node "$ROOT/scripts/lib/train-delta.mjs" decide --root "$ROOT" --old "$old_head" --new "$(git -C "$TRAIN" rev-parse HEAD)" 2>/dev/null)" || dj=""
      denv="$(node -e 'try { process.stdout.write(JSON.parse(process.argv[1]).env ?? "") } catch {}' "$dj" 2>/dev/null || true)"
      node -e 'try { for (const w of JSON.parse(process.argv[1]).why ?? []) console.log("  delta: " + w) } catch { console.log("  delta: no decision (train-delta.mjs failed) — a full re-gate") }' "$dj" 2>/dev/null || true
    fi
    if [ -n "$denv" ]; then
      say "DELTA re-gate (ADR 1229): the whole gate on the exact merged tree, with $denv — only what main's new commits can affect runs in those lanes"
      release_bus publish "{\"kind\":\"gate\",\"phase\":\"delta-regate\",\"prs\":\"$(IFS=,; echo "$*")\",\"tree\":\"$TRAIN_TREE\",\"lanes\":\"$denv\"}"
      # Forced for THIS gate only; a red here is settled (and bisected) as usual.
      # Save and restore whatever the caller had (train-delta.mjs refuses when one
      # is set, so this restores "unset"; it never assumes so).
      local grc=0 k saved=()
      for v in $denv; do k="${v%%=*}"; if [ -n "${!k+x}" ]; then saved+=("$k=${!k}"); else saved+=("$k"); fi; export "${v?}"; done
      gate_train "$@" || grc=$?
      for v in "${saved[@]}"; do case "$v" in *=*) export "${v?}" ;; *) unset "$v" ;; esac; done
      TRAIN_HEAD="$(git -C "$TRAIN" rev-parse HEAD)"
      settle "$grc" "$tries" "$@"
    else
      regate "$tries" "$@"
    fi
    return 0
  fi
  echo "             Re-run the train; if the new commits share no files with it, that is your call to make by hand." >&2
  exit 1
}
# bisect_halves <pr>… — called on a red that is the PRs' (blame).
# ADR 1229 D2, ONE-SIDED: gate the left half first. If it is green, it merges,
# and the right half rebuilt on that new main is — when its tree hash says so —
# the very tree the whole train just gated red: it is red without another gate,
# and it recurses (or is named) from there. Any difference in tree gates it.
# If the left half is red, the right half is gated too, as before: BOTH halves
# on the same main before acting on either (tracegate-ci 720b219), so two halves
# red on the same files are seen as siblings before any PR is blamed. Then: a
# do-not-bisect verdict on either red half stops the train; otherwise the green
# halves merge first (each with merge_train's tree check; a second green half
# finds main moved and is rebuilt and re-gated, as any moved main is), and the
# red halves recurse, rebuilt on the main that now holds the green ones.
# OPENWOP_TRAIN_ONE_SIDED=off gates both halves first every time.
bisect_halves() {
  local all=("$@") half=$(( $# / 2 ))
  local left=("${all[@]:0:half}") right=("${all[@]:half}")
  local lrc=0 rrc=0 lstate="" rstate="" whole_tree="$TRAIN_TREE"
  REMOTE_ELIGIBLE=0   # P6: bisection sub-gates run locally
  if on1229 OPENWOP_TRAIN_ONE_SIDED && [ "$DO_MERGE" -eq 1 ] && [ -z "$GATE_REF" ]; then
    say "train RED — bisecting: #${left[*]} | #${right[*]} (one-sided: the left half first)"
    if build_train "${left[@]}"; then gate_train "${left[@]}" || lrc=$?; lstate="$(save_state)"; else BLAME_VOID=1; fi
    if [ -n "$lstate" ] && [ "$lrc" -eq 0 ]; then
      restore_state "$lstate"; settle 0 0 "${left[@]}"
      [ -z "$STOP_VERDICT" ] || return 0
      build_train "${right[@]}" || { CONFLICTED+=("${right[@]}"); return 0; }
      TRAIN_HEAD="$(git -C "$TRAIN" rev-parse HEAD)"
      if [ "$TRAIN_TREE" = "$whole_tree" ]; then
        say "right half #${right[*]} on the new main IS the tree the whole train gated red (${whole_tree:0:12}) — red without another gate"
        release_bus publish "{\"kind\":\"gate\",\"phase\":\"inferred-red\",\"prs\":\"$(IFS=,; echo "${right[*]}")\",\"tree\":\"$whole_tree\"}"
        blame "${right[@]}"
        return 0
      fi
      echo "  right half #${right[*]} on the new main is tree ${TRAIN_TREE:0:12}, not the red ${whole_tree:0:12} — gating it"
      gate_train "${right[@]}" || rrc=$?
      TRAIN_HEAD="$(git -C "$TRAIN" rev-parse HEAD)"
      settle "$rrc" 0 "${right[@]}"
      return 0
    fi
    say "left half #${left[*]} is RED — gating the right half #${right[*]} on the same main before acting on either"
  else
    say "train RED — bisecting: #${left[*]} | #${right[*]} (gating both halves before acting on either)"
    if build_train "${left[@]}"; then gate_train "${left[@]}" || lrc=$?; lstate="$(save_state)"; else BLAME_VOID=1; fi
  fi
  if build_train "${right[@]}"; then gate_train "${right[@]}" || rrc=$?; rstate="$(save_state)"; else BLAME_VOID=1; fi
  if [ -n "$lstate" ] && [ "$lrc" -ne 0 ]; then restore_state "$lstate"; verdict_stops "$TRAIN_HEAD" "${left[@]}" && return 0; fi
  if [ -n "$rstate" ] && [ "$rrc" -ne 0 ]; then restore_state "$rstate"; verdict_stops "$TRAIN_HEAD" "${right[@]}" && return 0; fi
  if [ -n "$lstate" ] && [ "$lrc" -eq 0 ]; then restore_state "$lstate"; settle 0 0 "${left[@]}"; fi
  if [ -n "$rstate" ] && [ "$rrc" -eq 0 ]; then restore_state "$rstate"; settle 0 0 "${right[@]}"; fi
  if [ -n "$lstate" ] && [ "$lrc" -ne 0 ]; then restore_state "$lstate"; settle "$lrc" 0 "${left[@]}"; fi
  if [ -n "$rstate" ] && [ "$rrc" -ne 0 ]; then restore_state "$rstate"; settle "$rrc" 0 "${right[@]}"; fi
  return 0
}

# ── ADR 1229 D2: adaptive batches ────────────────────────────────────────────
# More PRs than the window are gated as consecutive batches, each built on the
# main the batch before it left. The window learns only from what a batch says
# about its PRs: a named culprit halves it, a batch that merged every PR grows
# it, and a stop that blames nobody leaves it alone.
WINDOW_TOOL="$ROOT/scripts/lib/train-window.mjs"
ADAPTIVE=0
if on1229 OPENWOP_TRAIN_ADAPTIVE && [ -z "$GATE_REF" ] && [ "$DO_MERGE" -eq 1 ] && [ -f "$WINDOW_TOOL" ]; then ADAPTIVE=1; fi
BATCHES=("${PRS[*]}")
if [ "$ADAPTIVE" -eq 1 ]; then
  WINDOW="$(node "$WINDOW_TOOL" get --root "$ROOT" 2>/dev/null || echo 0)"
  if [ "${WINDOW:-0}" -gt 0 ] 2>/dev/null && [ "${#PRS[@]}" -gt "$WINDOW" ]; then
    BATCHES=()
    while IFS= read -r b; do [ -n "$b" ] && BATCHES+=("$b"); done < <(node "$WINDOW_TOOL" chunks --size "$WINDOW" "${PRS[@]}")
    [ "${#BATCHES[@]}" -gt 0 ] || BATCHES=("${PRS[*]}")
  fi
  echo "  batch window: ${WINDOW:-?} (ADR 1229; ${#BATCHES[@]} batch(es) for ${#PRS[@]} PR(s))"
fi
LEFT_OPEN=()
bi=0
for batch in "${BATCHES[@]}"; do
  read -r -a B <<< "$batch"
  bi=$((bi + 1))
  if [ -n "$STOP_VERDICT" ] || [ "${#NOT_A_PR[@]}" -gt 0 ]; then LEFT_OPEN+=("${B[@]}"); continue; fi
  if [ "${#BATCHES[@]}" -gt 1 ]; then
    say "batch $bi of ${#BATCHES[@]}: #${B[*]}"
    if ! build_train "${B[@]}"; then CONFLICTED+=("${B[@]}"); continue; fi
  fi
  FLAKE_REGATED=0; RED_RETRIED=0; FLAKY_TREE=""; FLAKY_CARRIED=""
  c0=${#CULPRITS[@]}; n0=${#NOT_A_PR[@]}; k0=${#CONFLICTED[@]}
  if [ "${#BATCHES[@]}" -gt 1 ]; then BLAME_KEY="$TRACEGATE_TRAIN_ID-b$bi"; BLAME_ASKED=""; BLAME_VOID=""; fi
  ride "${B[@]}"
  # ADR 1253 P4: settle THIS batch's prediction against THIS batch's bisect. A drain
  # train runs several batches, and logging one answer per train scored none of them.
  if [ "${#BATCHES[@]}" -gt 1 ] && [ -z "$STOP_VERDICT" ] && [ "${#NOT_A_PR[@]}" -eq "$n0" ] && [ "$BISECT" = 1 ] \
     && [ "${#CONFLICTED[@]}" -eq "$k0" ] && [ -z "$BLAME_VOID" ]; then
    blame_settle --batch ${CULPRITS[@]+"${CULPRITS[@]:$c0}"}
  fi
  if [ "$ADAPTIVE" -eq 1 ]; then
    outcome=neutral
    if [ "${#CULPRITS[@]}" -gt "$c0" ]; then outcome=red
    elif [ -z "$STOP_VERDICT" ] && [ "${#NOT_A_PR[@]}" -eq "$n0" ]; then
      outcome=green; for pr in "${B[@]}"; do case " ${MERGED[*]:-} " in *" $pr "*) ;; *) outcome=neutral ;; esac; done
    fi
    echo "  batch window: $outcome → $(node "$WINDOW_TOOL" record --root "$ROOT" --outcome "$outcome" --prs "$(IFS=,; echo "${B[*]}")" 2>/dev/null || echo 'not recorded')"
  fi
done
if [ -n "$GATE_REF" ] && [ "${#CULPRITS[@]}" -gt 0 ]; then
  echo "probe RED: $BASE_REF ${BASE_OID:0:9} + ${GATE_REF}" >&2
  exit 1
fi
# Score a prediction only against a real bisect answer. None of these is one: a
# stop or a not-a-PR; --no-bisect (it blames every car); a half or batch that did
# not build (never gated, so an empty CULPRITS would read as "no culprit"). More
# than one batch settles each batch inside the loop above, under its own key.
# BLAME_VOID covers the bisect halves whose failed build is recorded nowhere else.
if [ -z "$STOP_VERDICT" ] && [ "${#NOT_A_PR[@]}" -eq 0 ] && [ "$BISECT" = 1 ] && [ "${#CONFLICTED[@]}" -eq 0 ] && [ -z "$BLAME_VOID" ] && [ "${#BATCHES[@]}" -le 1 ]; then blame_settle; fi
if [ -n "$STOP_VERDICT" ]; then
  OPEN_PRS=()
  for pr in "${PRS[@]}"; do
    case " ${MERGED[*]:-} ${CULPRITS[*]:-} ${NOT_A_PR[*]:-} " in *" $pr "*) ;; *) OPEN_PRS+=("$pr") ;; esac
  done
  echo >&2
  [ "${#MERGED[@]}" -gt 0 ] && echo "merge-train: green and handled before the stop: #${MERGED[*]}" >&2
  [ "${#CULPRITS[@]}" -gt 0 ] && echo "merge-train: RED, left open: #${CULPRITS[*]}" >&2
  echo "merge-train: STOPPED on $STOP_VERDICT (red sub-gate #${STOP_PRS[*]}): environment/load, not a PR. Nothing more merged, no PR blamed; left open: #${OPEN_PRS[*]:-}" >&2
  echo "             Why: $STOP_REASON" >&2
  echo "             Read the packets: node scripts/tracegate.mjs red list; re-run the train once the machine or main is fixed." >&2
  exit 1
fi
if [ "${#NOT_A_PR[@]}" -gt 0 ]; then
  echo >&2
  [ "${#MERGED[@]}" -gt 0 ] && echo "merge-train: green and handled: #${MERGED[*]}" >&2
  [ "${#CULPRITS[@]}" -gt 0 ] && echo "merge-train: RED, left open: #${CULPRITS[*]}" >&2
  echo "merge-train: NOT A PR, left open: #${NOT_A_PR[*]} — fix the test first: ${NOT_A_PR_WHY}" >&2
  [ "${#LEFT_OPEN[@]}" -eq 0 ] || echo "merge-train: later batches not gated, left open: #${LEFT_OPEN[*]}" >&2
  release_bus publish "{\"kind\":\"gate\",\"phase\":\"not-a-pr\",\"prs\":\"$(IFS=,; echo "${NOT_A_PR[*]}")\",\"files\":\"${NOT_A_PR_WHY}\"}"
  exit 1
fi
if [ "${#CULPRITS[@]}" -gt 0 ] || [ "${#CONFLICTED[@]}" -gt 0 ]; then
  echo >&2
  [ "${#MERGED[@]}" -gt 0 ] && echo "merge-train: green and handled: #${MERGED[*]}" >&2
  [ "${#CULPRITS[@]}" -eq 0 ] || echo "merge-train: RED, left open: #${CULPRITS[*]}" >&2
  [ "${#CONFLICTED[@]}" -eq 0 ] || echo "merge-train: a batch did not merge onto the new main (see above), left open: #${CONFLICTED[*]}" >&2
  exit 1
fi
[ -z "$FLAKY_LANDED" ] || echo "merge-train: GREEN-WITH-FLAKY — every PR landed; flaky (passed alone and in the serial lane, recorded): $FLAKY_LANDED"
