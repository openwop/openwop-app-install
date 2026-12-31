#!/usr/bin/env bash
# ADR 1166 D2, ADR 1232: the machine-wide heavy-step slot and its scheduler.
#
# CANONICAL COPY. openwop-app's scripts/heavy.sh and scripts/test-heavy.sh are
# the canonical copies. Every repo that vendors them must carry them byte for
# byte; `bash scripts/check-heavy-canonical.sh <repo-dir>…` says which do not
# (ADR 1232 D6). Edit here, then copy, never the other way round.
#
# One heavy step at a time across every repo on this Mac. Heavy means npm ci,
# tsc, a frontend build, or a vitest of more than about five files: run enough
# of those together and the machine swaps, and swap pressure turns real work
# into false reds (2026-11-27: two npm ci + a frontend tsc + a vitest pushed
# free swap to 718 MB within the hour the rule was announced).
#
# Usage:
#   bash scripts/heavy.sh [--light] [--class C] <session>:<step> -- <command...>
#   bash scripts/heavy.sh --status | --history [N] | --version
#
# PRIORITY CLASSES (ADR 1232 D2). When the slot frees, the waiter that goes next
# is chosen by, in order:
#   1. age: a waiter that has waited OPENWOP_HEAVY_STARVE_MIN (default 60) is
#      served before every younger one, so no class starves. AMONG AGED
#      waiters it is first come, first served by enqueue time, class only
#      breaking a tie (CORRECTED 2026-12-07: class order among the aged let
#      aged trains beat an older aged pre-pr for 3 h+ and two agent jobs gave
#      up at their 2 h bound);
#   2. class, highest first:
#        train   a merge-train gate (and its bisect sub-gates)
#        pre-pr  a pre-PR check: `npm run ci` / ci:quick by hand or pre-push
#        prove   the Tracegate daemon proving the next train's tree ahead of it
#                (ADR 1237 P4; user decision 2026-12-08: above agent, below
#                pre-pr). It yields to any gate mid-run, so it never holds up a
#                train; a pre-pr check waits at most one prove hold.
#        agent   an exploratory or agent run (the default)
#        health  a drain main-health quick check
#      `deploy` is a class too, but it never takes the slot: a deploy waits
#      only for another deploy to the same target, on the release bus
#      (ADR 0991 D9). heavy.sh runs a deploy-class command at once.
#   3. --light before heavy, within the same class (not among aged waiters);
#   4. first come, first served.
# Name the class with --class or OPENWOP_HEAVY_CLASS. Without one, the owner
# name decides, by this fixed table (so existing callers keep working):
#   *:deploy, *:deploy:*      -> deploy     *main-health*, *:health -> health
#   drain:*, night:*, heartbeat:*, rm:*, smash-gate:*, *:train* -> train
#   *:ci, *:ci-quick          -> pre-pr     *:prove, *:prove:*      -> prove
#   anything else             -> agent
# An OLDER copy (another repo before its next host sync) does not know `prove`:
# it reads such a ticket by owner name, as agent. Until every copy is synced a
# prove waiter can therefore be passed by an older copy's earlier agent waiter
# (a priority inversion, never two holders: the slot is still one mkdir).
#
# --light marks a SHORT job: at most ~5 test files, or one static check. It
# goes before heavy waiters of ITS OWN class, never before a higher class
# (MEASURED 2026-12-03: light agent checks jumping the queue starved trains to
# the 4-hour give-up). A light job still running after
# OPENWOP_HEAVY_LIGHT_MAX_MIN prints a warning that it is not light.
#
# BOUNDS PER CLASS (ADR 1232 D3). Each class has a maximum WAIT and a maximum
# HOLD, in seconds (0 = unbounded):
#                 wait     hold
#   train        14400    43200   (a bisecting train runs several gates)
#   pre-pr       14400    10800
#   prove         3600     7200   (a speculation an hour old is likely stale:
#                                   it gives up, and the next tick re-plans)
#   agent         7200     7200
#   health       14400     5400
# Override with OPENWOP_HEAVY_MAX_WAIT_<CLASS> / OPENWOP_HEAVY_MAX_HOLD_<CLASS>
# (CLASS upper-case, PRE_PR for pre-pr), or for every class with
# OPENWOP_HEAVY_MAX_WAIT / OPENWOP_HEAVY_MAX_HOLD, or per call with --max-wait /
# --max-hold. Past its wait a waiter gives up loudly: exit 75, a line on stderr,
# a `gave-up` row in the history. An AGED pre-pr or agent waiter does not give
# up while it waits only for a holder or an older aged waiter in this slot:
# that work is itself bounded by max hold, and giving up would discard the
# turn aging earned it (2026-12-07). The hold has a ceiling,
# OPENWOP_HEAVY_AGED_WAIT_X (default 3) times its max wait, because a stopped
# waiter or a lease-less holder ahead of it is NOT bounded. It still gives up
# while it waits on memory or another repo's slot. Past its hold the holder stops its command
# (TERM to the whole process tree, KILL after OPENWOP_HEAVY_KILL_GRACE_S,
# default 30) and exits 124: a wedged step must not keep the machine
# (MEASURED 2026-12-03: kicktodo's stale self-test hung inside the slot 1 h 50 m).
# A step that must not be cut in half says so: heavy.sh exports
# OPENWOP_HEAVY_PHASE_FILE, and while that file reads `merging` (merge-train.sh
# writes it around its merge phase) a passed max hold is DEFERRED, for at most
# OPENWOP_HEAVY_PHASE_GRACE_S more (default 3600; 0 = for as long as it says so).
#
# LEASE (ADR 1232 D4). The holder renews a lease every OPENWOP_HEAVY_RENEW_S
# (default 20) carrying a fencing token. A waiter replaces a slot whose holder
# pid is dead at once, and a slot whose lease is older than
# OPENWOP_HEAVY_LEASE_TTL_S (default 120) once IT has watched the lease stay
# stale for another full TTL while awake (a waiter that just woke from a laptop
# sleep starts counting again, so a sleep never reads as a dead holder). A
# holder that finds its token gone has lost the slot: it stops its command and
# exits 124, and it never removes the slot it no longer owns. A slot written by
# an older heavy.sh has no lease and is judged by its pid alone.
#
# BESIDE (ADR 1232 D5, default off). With OPENWOP_HEAVY_BESIDE=on a --light
# pre-pr or agent job may run BESIDE the holder at background priority
# (`taskpolicy -b`, else `nice -n 15`) instead of waiting, one such job at a
# time, only while memory pressure is normal and the holder's own load history
# shows room: the highest 1-minute load average it sampled over its last
# OPENWOP_HEAVY_BESIDE_MIN_SAMPLES renewals, plus one, must be at most
# OPENWOP_HEAVY_BESIDE_LOAD_PCT (default 60) percent of the cores. Otherwise
# it waits like any other job: one heavy job at a time.
#
# BESIDE SHADOW (ADR 1253 D5). While BESIDE is off, a --light pre-pr or agent
# waiter still evaluates that same rule on every poll and notes the first moment
# it would have been admitted. Its history row carries, as `beside_shadow_s`, the
# seconds between that moment and its real grant (or give-up): the wait a beside
# run would have removed. It changes nothing about who runs when. It is an upper
# bound: the one-beside-job-at-a-time limit is not modelled, so two waiters in
# the same gap both count it.
#
# HISTORY (ADR 1232 D7). Every grant, give-up, nested run and unslotted run is
# appended to OPENWOP_HEAVY_HISTORY (default <state dir>/history.tsv), one
# tab-separated line: end epoch, end UTC, owner, class, light, outcome, waited
# s, held s, exit, host, pid, beside, load at grant, token, beside shadow s. Outcomes: ran,
# gave-up, expired (max hold), lost (lease), nested, unslotted, off.
# `--status` summarises the last 24 h; `--history N` prints the last N lines.
#
# NESTING. The holder exports OPENWOP_HEAVY_HELD=<its pid> to the command. A
# heavy.sh started under a live holder (by that variable, or because the holder
# is one of its ancestors when an intermediate tool scrubbed the environment)
# runs its command at once instead of queueing behind itself, and exports
# OPENWOP_HEAVY_HELD=<the holder's pid> to it, so a holder that did not export
# it (heavy-priority.sh, a scrubbed env) still reads as held. So
# drain/night-run -> heavy.sh -> merge-train.sh -> npm run ci -> ci.sh (which
# takes the slot itself) acquires ONCE. ISOLATION: a test that points the slot
# somewhere else must point ALL of it there (slot, queue, state, foreign
# slots), or heavy.sh refuses with exit 64. A half-isolated test would queue
# behind the real machine while running inside the real holder: a deadlock.
#
# The slot is host-wide, not repo-wide: every checkout of every repo on this
# machine shares it. A waiter also waits while memory is critical (see swap_ok).
#
# Exit codes:
#   0..123  the command's own exit code, passed through
#   124     the command was STOPPED: it passed its max hold, or lost its lease
#   75      gave up waiting (--max-wait) and did NOT run the command
#   64      usage error (or a half-isolated slot); 69 the slot dir is unusable
#
# Environment (paths):
#   OPENWOP_HEAVY_SLOT_DIR     held-slot directory   (default ~/.openwop-heavy-slot)
#   OPENWOP_HEAVY_QUEUE_DIR    waiter tickets        (default ~/.openwop-heavy-queue)
#   OPENWOP_HEAVY_STATE_DIR    tokens, beside slot   (default ~/.openwop-heavy-state)
#   OPENWOP_HEAVY_HISTORY      grant history         (default <state dir>/history.tsv)
#   OPENWOP_HEAVY_FOREIGN_SLOTS  colon-separated slot dirs that OTHER repos'
#                              slot scripts claim (default ~/.heavy-slot, the
#                              CasaVoga probe slot); a live claim there is
#                              waited for. Empty = none.
# Environment (behaviour):
#   OPENWOP_HEAVY_CLASS        the class (as --class)
#   OPENWOP_HEAVY_MIN_SWAP_MB  free swap to require where no pressure level exists (1024)
#   OPENWOP_HEAVY_POLL         poll interval seconds (default 10)
#   OPENWOP_HEAVY_STARVE_MIN   age that beats class (default 60; legacy name
#                              OPENWOP_HEAVY_LIGHT_STARVE_MIN is still read)
#   OPENWOP_HEAVY_LIGHT_MAX_MIN  a light job running longer warns (default 10)
#   OPENWOP_HEAVY_AGED_WAIT_X  ceiling on an aged pre-pr/agent waiter's held max
#                              wait, as a multiple of it (default 3; 1 = no hold)
#   OPENWOP_HEAVY_SLOT=off     no slot at all: run the command directly (CI
#                              containers, machines without the slot dir)
#   OPENWOP_HEAVY_HELD         set BY heavy.sh for its command (see Nesting)
#
# Never kill the holder by hand; wait, or investigate it (--status).
set -uo pipefail

HEAVY_PROTOCOL=2

D_SLOT_DIR="$HOME/.openwop-heavy-slot"
D_QUEUE_DIR="$HOME/.openwop-heavy-queue"
D_STATE_DIR="$HOME/.openwop-heavy-state"
SLOT_DIR="${OPENWOP_HEAVY_SLOT_DIR:-$D_SLOT_DIR}"
QUEUE_DIR="${OPENWOP_HEAVY_QUEUE_DIR:-$D_QUEUE_DIR}"
STATE_DIR="${OPENWOP_HEAVY_STATE_DIR:-$D_STATE_DIR}"
HISTORY="${OPENWOP_HEAVY_HISTORY:-$STATE_DIR/history.tsv}"
FOREIGN_SLOTS="${OPENWOP_HEAVY_FOREIGN_SLOTS-$HOME/.heavy-slot}"
MIN_SWAP_MB="${OPENWOP_HEAVY_MIN_SWAP_MB:-1024}"
POLL="${OPENWOP_HEAVY_POLL:-10}"
# Seconds, from the documented minute knobs; the _S forms are test seams.
STARVE_S="${OPENWOP_HEAVY_STARVE_S:-${OPENWOP_HEAVY_LIGHT_STARVE_S:-$(( ${OPENWOP_HEAVY_STARVE_MIN:-${OPENWOP_HEAVY_LIGHT_STARVE_MIN:-60}} * 60 ))}}"
LIGHT_MAX_S="${OPENWOP_HEAVY_LIGHT_MAX_S:-$(( ${OPENWOP_HEAVY_LIGHT_MAX_MIN:-10} * 60 ))}"
LEASE_TTL_S="${OPENWOP_HEAVY_LEASE_TTL_S:-120}"
RENEW_S="${OPENWOP_HEAVY_RENEW_S:-20}"
KILL_GRACE_S="${OPENWOP_HEAVY_KILL_GRACE_S:-30}"
PHASE_GRACE_S="${OPENWOP_HEAVY_PHASE_GRACE_S:-3600}"
# A slot dir with no owner file older than this was left by a crash between
# mkdir and the owner write.
ORPHAN_S="${OPENWOP_HEAVY_ORPHAN_S:-60}"
BESIDE="${OPENWOP_HEAVY_BESIDE:-off}"
# An aged pre-pr/agent waiter's held max wait still ends at this multiple of it.
AGED_WAIT_X="${OPENWOP_HEAVY_AGED_WAIT_X:-3}"
BESIDE_LOAD_PCT="${OPENWOP_HEAVY_BESIDE_LOAD_PCT:-60}"
BESIDE_MIN_SAMPLES="${OPENWOP_HEAVY_BESIDE_MIN_SAMPLES:-6}"

CLASS=""; LIGHT=0
MAX_WAIT="${OPENWOP_HEAVY_MAX_WAIT:-}"
MAX_HOLD="${OPENWOP_HEAVY_MAX_HOLD:-}"
OWNER_FILE="$SLOT_DIR/owner"
LEASE_FILE="$SLOT_DIR/lease"
LOAD_FILE="$SLOT_DIR/load"
BESIDE_DIR="$STATE_DIR/beside"
TICKET=""

say() { printf 'heavy: %s\n' "$*" >&2; }
die() { say "$1"; exit "$2"; }

usage() {
  awk 'NR > 1 && !/^#/ { exit } NR > 1' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 64
}

now() { date +%s; }
utc() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }
host_name() { hostname -s 2>/dev/null || hostname; }

# mtime in epoch seconds, BSD or GNU stat.
# GNU stat first: on Linux `stat -f %m f` is a file-SYSTEM query that prints the
# volume's status for f to stdout before failing on "%m", so the BSD-first order
# returned junk there and an ownerless slot never read as old (remote gate VM,
# 2026-12-29). BSD stat rejects -c on stderr alone, so the fallback stays clean.
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0; }

# --- classes -----------------------------------------------------------------
class_for_owner() {
  case "$1" in
    *:deploy|*:deploy:*) echo deploy ;;
    *main-health*|*:health|*:health:*) echo health ;;
    drain:*|night:*|heartbeat:*|rm:*|smash-gate:*|train:*|*:train|*:train:*|*:train-*) echo train ;;
    *:ci|*:ci-quick) echo pre-pr ;;
    *:prove|*:prove:*) echo prove ;;
    *) echo agent ;;
  esac
}
class_prio() {
  case "$1" in deploy) echo 0 ;; train) echo 1 ;; pre-pr) echo 2 ;; prove) echo 3 ;; agent) echo 4 ;; health) echo 5 ;; *) echo 4 ;; esac
}
valid_class() { case "$1" in deploy|train|pre-pr|prove|agent|health) return 0 ;; *) return 1 ;; esac; }
class_var() { printf '%s' "$1" | tr 'a-z-' 'A-Z_'; }
class_default_wait() {
  case "$1" in train|pre-pr|health) echo 14400 ;; prove) echo 3600 ;; *) echo 7200 ;; esac
}
class_default_hold() {
  case "$1" in train) echo 43200 ;; pre-pr) echo 10800 ;; health) echo 5400 ;; *) echo 7200 ;; esac
}
# Per-class value: explicit (flag or the all-class variable) > per-class variable > default.
class_bound() { # class_bound wait|hold <class> <explicit>
  local kind=$1 cls=$2 explicit=$3 var
  [ -n "$explicit" ] && { echo "$explicit"; return 0; }
  if [ "$kind" = wait ]; then var="OPENWOP_HEAVY_MAX_WAIT_$(class_var "$cls")"; else var="OPENWOP_HEAVY_MAX_HOLD_$(class_var "$cls")"; fi
  if [ -n "${!var:-}" ]; then echo "${!var}"; return 0; fi
  if [ "$kind" = wait ]; then class_default_wait "$cls"; else class_default_hold "$cls"; fi
}

# --- memory --------------------------------------------------------------------
# sysctl lives in /usr/sbin, which a background or launchd shell often lacks on
# PATH. A bare `sysctl` there fails silently, the pressure reads empty, and the
# waiter falls back to the swap floor (2026-11-30: a peer's wrapper did exactly
# this and stalled the queue head).
SYSCTL=$(command -v sysctl 2>/dev/null || true)
[ -z "$SYSCTL" ] && [ -x /usr/sbin/sysctl ] && SYSCTL=/usr/sbin/sysctl

# Free swap in whole MB. A machine with no swap at all reports "none", which is
# not a reason to wait forever.
free_swap_mb() {
  if [ -n "$SYSCTL" ] && "$SYSCTL" -n vm.swapusage >/dev/null 2>&1; then
    "$SYSCTL" -n vm.swapusage | sed -n 's/.*free = \([0-9.][0-9.]*\)M.*/\1/p' | cut -d. -f1
    return 0
  fi
  if [ -r /proc/meminfo ]; then
    local kb total
    kb=$(awk '/^SwapFree:/ {print $2}' /proc/meminfo 2>/dev/null)
    total=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo 2>/dev/null)
    if [ "${total:-0}" = "0" ]; then echo none; else echo $(( ${kb:-0} / 1024 )); fi
    return 0
  fi
  echo none
}

# macOS: the kernel's own memory-pressure level (1 normal, 2 warn, 4 critical).
# Empty where the sysctl does not exist (Linux).
pressure_level() {
  if [ -n "${OPENWOP_HEAVY_PRESSURE_LEVEL:-}" ]; then echo "$OPENWOP_HEAVY_PRESSURE_LEVEL"; return 0; fi
  [ -n "$SYSCTL" ] && "$SYSCTL" -n kern.memorystatus_vm_pressure_level 2>/dev/null || true
}

# MEASURED 2026-11-30 (MacBook-Pro-48, 32 GiB, 70 days up): RAM 50% free and the
# kernel at pressure level 1 (normal), yet free swap read 682 MB of 17408 MB, so
# every waiter sat on "waiting for swap" forever. macOS adds swap files on demand
# and keeps long-idle pages in them, so FREE SWAP IS NOT A PRESSURE SIGNAL there.
# Where the kernel reports a level, trust it: normal/warn → run (one step),
# critical → wait. The swap floor stays the rule where no level exists (Linux).
swap_ok() {
  local free level
  level=$(pressure_level)
  case "$level" in
    # At warn the one step runs: the memory warn reflects is held by sessions and
    # apps, not by waiters, and waiting cannot free it (2026-11-30). Only critical waits.
    1|2) return 0 ;;
    4) return 1 ;;
  esac
  free=$(free_swap_mb)
  case "$free" in ''|none|*[!0-9]*) return 0 ;; esac
  [ "$free" -ge "$MIN_SWAP_MB" ]
}

# 1-minute load average and core count (test seams: OPENWOP_HEAVY_LOAD1 / _NCPU).
load1() {
  if [ -n "${OPENWOP_HEAVY_LOAD1:-}" ]; then echo "$OPENWOP_HEAVY_LOAD1"; return 0; fi
  if [ -n "$SYSCTL" ] && "$SYSCTL" -n vm.loadavg >/dev/null 2>&1; then
    "$SYSCTL" -n vm.loadavg | tr -d '{}' | awk '{print $1}'; return 0
  fi
  [ -r /proc/loadavg ] && { awk '{print $1}' /proc/loadavg; return 0; }
  echo ""
}
ncpu() {
  if [ -n "${OPENWOP_HEAVY_NCPU:-}" ]; then echo "$OPENWOP_HEAVY_NCPU"; return 0; fi
  if [ -n "$SYSCTL" ] && "$SYSCTL" -n hw.ncpu >/dev/null 2>&1; then "$SYSCTL" -n hw.ncpu; return 0; fi
  getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1
}

# --- the slot --------------------------------------------------------------------
owner_pid() { sed -n 's/^pid=//p' "$OWNER_FILE" 2>/dev/null | head -1; }
owner_field() { sed -n "s/^$1=//p" "$OWNER_FILE" 2>/dev/null | head -1; }
lease_epoch() { awk '{print $1}' "$LEASE_FILE" 2>/dev/null | head -1; }
# Who holds it: the fencing token when the holder wrote one, else its pid.
slot_identity() { local t; t=$(owner_field token); [ -n "$t" ] && echo "token:$t" || echo "pid:$(owner_pid)"; }

# slot_state: free | live | dead (holder pid gone, or an orphaned dir) | lease
# (a new-protocol holder whose lease is older than the TTL; the waiter decides).
slot_state() {
  [ -d "$SLOT_DIR" ] || { echo free; return 0; }
  local pid le
  pid=$(owner_pid)
  if [ -z "$pid" ]; then
    # A slot being created has no owner file for an instant; a crash between
    # mkdir and the owner write leaves one forever.
    if [ $(( $(now) - $(mtime "$SLOT_DIR") )) -ge "$ORPHAN_S" ]; then echo dead; else echo live; fi
    return 0
  fi
  kill -0 "$pid" 2>/dev/null || { echo dead; return 0; }
  le=$(lease_epoch)
  case "$le" in ''|*[!0-9]*) echo live; return 0 ;; esac   # an older heavy.sh: pid only
  if [ $(( $(now) - le )) -ge "$LEASE_TTL_S" ]; then echo lease; else echo live; fi
}
slot_live() { case "$(slot_state)" in live|lease) return 0 ;; *) return 1 ;; esac; }

# Remove the slot only if it is still the one we judged stale. A steal lock keeps
# two waiters from both judging and the second removing the first one's new slot.
replace_slot() { # replace_slot <identity judged stale> <why>
  local lock="$SLOT_DIR.steal" gone
  if ! mkdir "$lock" 2>/dev/null; then
    # A stealer that died holding the lock must not wedge every later steal.
    [ $(( $(now) - $(mtime "$lock") )) -ge 30 ] && rm -rf "$lock"
    return 1
  fi
  if [ -d "$SLOT_DIR" ] && [ "$(slot_identity)" = "$1" ]; then
    say "replacing stale slot ($2: owner $(owner_field owner) pid $(owner_pid))"
    gone="$STATE_DIR/replaced.$$.$(now)"
    mv "$SLOT_DIR" "$gone" 2>/dev/null && rm -rf "$gone"
  fi
  rmdir "$lock" 2>/dev/null
  return 0
}

# --- the queue -----------------------------------------------------------------
# A ticket is `<epoch>-<pid>` holding one line
#   `<owner> waiting since <ts> class=<class>` + ` [light]` for a light waiter.
# Older heavy.sh copies wrote no class (read from the owner name) and find the
# pid after the last `-`, the age before the first, and light by the trailing tag.
ticket_light() { grep -q ' \[light\]$' "$1" 2>/dev/null; }
ticket_class() {
  local c
  c=$(sed -n 's/.* class=\([a-z-]*\).*/\1/p' "$1" 2>/dev/null | head -1)
  if valid_class "$c"; then echo "$c"; else class_for_owner "$(awk '{print $1; exit}' "$1" 2>/dev/null)"; fi
}

# Serving order (see the header): aged first, FIFO among the aged (class only on
# a tie); among the young, class, then light, then FIFO.
# Prints the ticket name that goes next.
#
# Aged FIFO (2026-12-07) needs every queued copy to agree. A ticket written by a
# copy that knows it carries ` aged=fifo`; while any class= ticket lacks it, the
# aged are ranked by class as before (ADR 1232 D2), for the same reason as below:
# an old copy holding an aged train and a new copy holding an older aged agent
# would each wait for the other with the slot free.
#
# Mixed versions (ADR 1232 D2): while ANY waiter's ticket has no `class=` (an
# older heavy.sh is queued on this machine), every copy serves by the OLD rule
# (aged heavy, then light, then heavy, each FIFO by ticket name), because the old
# copy can compute nothing else. Two copies that disagree on who is next would
# each wait for the other (neither goes), or both decide they are next (they
# race the mkdir, which is safe, but the order is then nobody's).
next_ticket() {
  local t name epoch age aged prio lt fifo=1
  local nw; nw=$(now)
  if next_ticket_legacy_needed; then next_ticket_legacy "$nw"; return; fi
  aged_fifo_agreed || fifo=0
  for t in "$QUEUE_DIR"/*; do
    [ -e "$t" ] || continue
    name=${t##*/}
    epoch=${name%%-*}
    case "$epoch" in ''|*[!0-9]*) epoch=$nw ;; esac
    age=$(( nw - 10#$epoch ))
    if [ "$age" -ge "$STARVE_S" ]; then aged=0; else aged=1; fi
    prio=$(class_prio "$(ticket_class "$t")")
    # Light-first only among the young: past the age bound it is first come, first served.
    if [ "$aged" = 1 ] && ticket_light "$t"; then lt=0; else lt=1; fi
    # Among the aged, enqueue time first and class only on a tie.
    if [ "$aged" = 0 ] && [ "$fifo" = 1 ]; then
      printf '%s %s %s %s %s\n' "$aged" "$((10#$epoch))" "$prio" "$lt" "$name"
    else
      printf '%s %s %s %s %s\n' "$aged" "$prio" "$lt" "$((10#$epoch))" "$name"
    fi
  done | sort -k1,1n -k2,2n -k3,3n -k4,4n -k5,5 | head -1 | cut -d' ' -f5
}

aged_fifo_agreed() { # does every queued ticket come from a copy that serves the aged FIFO?
  local t
  for t in "$QUEUE_DIR"/*; do
    [ -e "$t" ] || continue
    grep -q ' aged=fifo' "$t" 2>/dev/null || return 1
  done
  return 0
}
queue_rule() { # the rule next_ticket applies now, in words (for --status)
  if next_ticket_legacy_needed; then echo "an old heavy.sh is queued: aged heavy, then light, then heavy, FIFO"
  elif ! aged_fifo_agreed; then echo "a pre-2026-12-07 heavy.sh is queued: age past $(( STARVE_S / 60 )) min, then train > pre-pr > agent > health, then light, then FIFO"
  else echo "waiters past $(( STARVE_S / 60 )) min first, FIFO by enqueue time; then train > pre-pr > agent > health, then light, then FIFO"
  fi
}

next_ticket_legacy_needed() {
  local t
  for t in "$QUEUE_DIR"/*; do
    [ -e "$t" ] || continue
    grep -q ' class=[a-z-]' "$t" 2>/dev/null || return 0
  done
  return 1
}
# The pre-ADR-1232 rule, byte for byte in what it prints.
next_ticket_legacy() {
  local nw=$1 t name age rank
  for t in "$QUEUE_DIR"/*; do
    [ -e "$t" ] || continue
    name=${t##*/}
    case "${name%%-*}" in ''|*[!0-9]*) age=0 ;; *) age=$(( nw - 10#${name%%-*} )) ;; esac
    if ticket_light "$t"; then rank=1
    elif [ "$age" -ge "$STARVE_S" ]; then rank=0
    else rank=2; fi
    printf '%s %s\n' "$rank" "$name"
  done | sort | head -1 | cut -d' ' -f2
}

prune_dead_tickets() {
  local t tp
  for t in "$QUEUE_DIR"/*; do
    [ -e "$t" ] || continue
    tp=${t##*-}
    [ "$tp" = "$$" ] && continue
    kill -0 "$tp" 2>/dev/null || rm -f "$t"
  done
}

# --- nesting and foreign slots ---------------------------------------------------
is_ancestor() { # is <pid> this process or one of its ancestors?
  local want=$1 p=$$ i=0
  while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null && [ "$i" -lt 64 ]; do
    [ "$p" = "$want" ] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' '); i=$((i + 1))
  done
  return 1
}

# Running under the live holder (or a live beside job)? By the exported pid, or
# (when a tool between them scrubbed the environment) by ancestry. Sets
# NESTED_HOLDER to the holder's pid, which the nested run exports.
NESTED_HOLDER=
held_by_ancestor() {
  local owner bpid
  NESTED_HOLDER=
  if [ -d "$SLOT_DIR" ]; then
    owner=$(owner_pid)
    case "$owner" in
      ''|*[!0-9]*) ;;
      *) if kill -0 "$owner" 2>/dev/null; then
           [ "${OPENWOP_HEAVY_HELD:-}" = "$owner" ] && { NESTED_HOLDER=$owner; return 0; }
           is_ancestor "$owner" && { NESTED_HOLDER=$owner; return 0; }
         fi ;;
    esac
  fi
  if [ -d "$BESIDE_DIR" ]; then
    bpid=$(sed -n 's/^pid=//p' "$BESIDE_DIR/owner" 2>/dev/null | head -1)
    case "$bpid" in
      ''|*[!0-9]*) ;;
      *) if kill -0 "$bpid" 2>/dev/null; then
           [ "${OPENWOP_HEAVY_HELD:-}" = "$bpid" ] && { NESTED_HOLDER=$bpid; return 0; }
           is_ancestor "$bpid" && { NESTED_HOLDER=$bpid; return 0; }
         fi ;;
    esac
  fi
  return 1
}

# A slot claimed by ANOTHER repo's slot script (MEASURED 2026-12-03: the
# CasaVoga probe slot lives in ~/.heavy-slot, so a CasaVoga train and an
# openwop-app train gated at once three times in a day). Its format is not ours:
# a `pid` file, or `pid=` in `owner`, or the first ` pid N` in `owner`. Prints a
# description and returns 0 while a live claim exists. A claim held by one of our
# own ancestors is not a wait.
foreign_holder() {
  local d pid desc IFS=:
  for d in $FOREIGN_SLOTS; do
    [ -n "$d" ] && [ -d "$d" ] || continue
    [ "$d" = "$SLOT_DIR" ] && continue
    pid=""
    [ -f "$d/pid" ] && pid=$(tr -dc '0-9' < "$d/pid" | head -c 12)
    [ -n "$pid" ] || pid=$(sed -n 's/^pid=\([0-9][0-9]*\).*/\1/p' "$d/owner" 2>/dev/null | head -1)
    [ -n "$pid" ] || pid=$(sed -n 's/.* pid \([0-9][0-9]*\).*/\1/p' "$d/owner" 2>/dev/null | head -1)
    [ -n "$pid" ] || continue
    kill -0 "$pid" 2>/dev/null || continue
    is_ancestor "$pid" && continue
    desc=$(head -1 "$d/owner" 2>/dev/null)
    echo "${desc:-pid $pid} (foreign slot $d)"
    return 0
  done
  return 1
}

# All of the slot, or none of it: a test that moved the slot but not the queue
# would wait its turn behind the REAL machine's waiters while running inside the
# real holder (ADR 1232 D4 — the kicktodo self-test deadlock class).
check_isolation() {
  local moved=0 kept=0
  for pair in "$SLOT_DIR:$D_SLOT_DIR" "$QUEUE_DIR:$D_QUEUE_DIR" "$STATE_DIR:$D_STATE_DIR"; do
    if [ "${pair%%:*}" = "${pair#*:}" ]; then kept=$((kept + 1)); else moved=$((moved + 1)); fi
  done
  if [ "$moved" -gt 0 ] && [ "$kept" -gt 0 ]; then
    die "half-isolated slot: slot=$SLOT_DIR queue=$QUEUE_DIR state=$STATE_DIR. Move all three (and set OPENWOP_HEAVY_FOREIGN_SLOTS), or none" 64
  fi
  if [ "$moved" -gt 0 ] && [ -z "${OPENWOP_HEAVY_FOREIGN_SLOTS+set}" ]; then
    die "isolated slot but OPENWOP_HEAVY_FOREIGN_SLOTS is unset: it would wait on the real ~/.heavy-slot. Set it (empty = none)" 64
  fi
}

# --- history -----------------------------------------------------------------------
history_row() { # outcome waited held exit beside load token
  local dir; dir=$(dirname "$HISTORY")
  mkdir -p "$dir" 2>/dev/null || return 0
  [ -s "$HISTORY" ] || printf '# end_epoch\tend_utc\towner\tclass\tlight\toutcome\twaited_s\theld_s\texit\thost\tpid\tbeside\tload1\ttoken\tbeside_shadow_s\n' >> "$HISTORY" 2>/dev/null
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(now)" "$(utc)" "$(printf '%s' "$OWNER" | tr '\t\n' '  ')" "$CLASS" "$LIGHT" "$1" "$2" "$3" "$4" \
    "$(host_name)" "$$" "$5" "$6" "$7" "${SHADOW_SAVED:-0}" >> "$HISTORY" 2>/dev/null || true
}

history_summary() {
  [ -r "$HISTORY" ] || { echo "history: none yet ($HISTORY)"; return 0; }
  local since; since=$(( $(now) - 86400 ))
  echo "history (last 24 h, $HISTORY):"
  awk -F'\t' -v since="$since" '
    /^#/ || $1 < since { next }
    { c=$4; o=$6
      if (o=="ran"||o=="expired"||o=="lost") { n[c]++; w[c]+=$7; if ($7>mw[c]) mw[c]=$7; h[c]+=$8; if ($12==1) b[c]++ }
      else if (o=="gave-up") g[c]++
      else if (o=="unslotted") u[c]++
      if (o=="expired") e[c]++
      if (o=="lost") l[c]++
      seen[c]=1 }
    END { for (c in seen) printf "  %-7s grants %d, mean wait %ds, max wait %ds, mean hold %ds, gave up %d, expired %d, lost %d, beside %d, unslotted %d\n",
            c, n[c], (n[c]? w[c]/n[c] : 0), mw[c], (n[c]? h[c]/n[c] : 0), g[c], e[c], l[c], b[c], u[c] }' "$HISTORY" | sort
  awk -F'\t' -v since="$since" '
    /^#/ || $1 < since || $15 == "" { next }
    { rows++; if ($15 > 0) { n++; s += $15 } }
    END { if (rows) printf "  beside shadow: %d of %d waiter(s) could have started earlier beside a holder, %ds of wait in all (upper bound; ADR 1253 D5)\n", n, rows, s }' "$HISTORY"
}

# --- process tree ---------------------------------------------------------------------
descendants() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do echo "$c"; descendants "$c"; done; }
kill_tree() { # kill_tree <SIG> <pid>: children are listed first, so none escapes by reparenting
  local all; all="$(descendants "$2") $2"
  # shellcheck disable=SC2086
  kill -"$1" $all 2>/dev/null || true
}

print_status() {
  local free st
  free=$(free_swap_mb)
  echo "heavy slot: $SLOT_DIR (protocol $HEAVY_PROTOCOL)"
  st=$(slot_state)
  case "$st" in
    live|lease)
      echo "holder: $(owner_field owner) ($(owner_field class | grep . || echo heavy), pid $(owner_pid), host $(owner_field host), since $(owner_field started))"
      echo "command: $(owner_field command)"
      if [ -n "$(lease_epoch)" ]; then
        echo "lease: renewed $(( $(now) - $(lease_epoch) ))s ago (ttl ${LEASE_TTL_S}s)$([ "$st" = lease ] && echo ' — STALE, a waiter replaces it after another ttl awake')"
        [ -n "$(owner_field deadline)" ] && [ "$(owner_field deadline)" != 0 ] && echo "max hold: stops at $(date -u -r "$(owner_field deadline)" '+%H:%M:%SZ' 2>/dev/null || owner_field deadline)"
      else
        echo "lease: none (an older heavy.sh holds it; judged by pid alone)"
      fi ;;
    dead) echo "holder: STALE (pid $(owner_pid) is not running; the next waiter replaces it)" ;;
    *) echo "holder: free" ;;
  esac
  if fh=$(foreign_holder); then echo "foreign holder: $fh (this slot waits for it)"; fi
  if [ -d "$BESIDE_DIR" ]; then echo "beside: $(sed -n 's/^owner=//p' "$BESIDE_DIR/owner" 2>/dev/null) (pid $(sed -n 's/^pid=//p' "$BESIDE_DIR/owner" 2>/dev/null))"; fi
  echo "beside mode: $BESIDE (light pre-pr/agent jobs beside a holder at background priority)"
  echo "swap free: ${free} MB (need >= ${MIN_SWAP_MB} MB unless the kernel reports normal memory pressure)"
  echo "memory pressure level: $(pressure_level || true) (1 normal, 2 warn, 4 critical; empty = not reported)"
  echo "load: $(load1) on $(ncpu) cores"
  echo "waiting: $(find "$QUEUE_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')"
  echo "next up: $(next_ticket 2>/dev/null || true) ($(queue_rule 2>/dev/null || true))"
  find "$QUEUE_DIR" -type f 2>/dev/null | sort | head -15 | while read -r t; do
    if ticket_light "$t"; then l=light; else l=heavy; fi
    echo "  $l  $(sed -e 's/ \[light\]$//' -e 's/ aged=fifo$//' -e 's/ class=[a-z-]*$//' "$t" 2>/dev/null) [$(ticket_class "$t")]"
  done
  history_summary
}

# --- argument parsing -----------------------------------------------------------------
if [ "$#" -eq 0 ]; then usage; fi
case "$1" in
  -h|--help) usage ;;
  --status) print_status; exit 0 ;;
  --version) echo "heavy.sh protocol $HEAVY_PROTOCOL"; exit 0 ;;
  --history)
    n="${2:-20}"; case "$n" in ''|*[!0-9]*) n=20 ;; esac
    [ -r "$HISTORY" ] && tail -n "$n" "$HISTORY"; exit 0 ;;
esac

while [ "$#" -gt 0 ]; do
  case "$1" in
    --light) LIGHT=1; shift ;;
    --class) CLASS="${2:?--class needs a class}"; shift 2 ;;
    --max-wait) MAX_WAIT="${2:?--max-wait needs seconds}"; shift 2 ;;
    --max-hold) MAX_HOLD="${2:?--max-hold needs seconds}"; shift 2 ;;
    --min-swap-mb) MIN_SWAP_MB="${2:?--min-swap-mb needs MB}"; shift 2 ;;
    --) shift; break ;;
    -*) say "unknown option: $1"; usage ;;
    *) break ;;
  esac
done

[ "$#" -gt 0 ] || { say "missing <session:step>"; usage; }
OWNER="$1"; shift
[ "$#" -gt 0 ] && [ "$1" = "--" ] && shift
[ "$#" -gt 0 ] || { say "missing command after --"; usage; }

case "$OWNER" in
  *:*) ;;
  *) say "the owner must read <session>:<step>, got '$OWNER'"; usage ;;
esac
[ -n "$CLASS" ] || CLASS="${OPENWOP_HEAVY_CLASS:-}"
[ -n "$CLASS" ] || CLASS=$(class_for_owner "$OWNER")
valid_class "$CLASS" || { say "unknown class '$CLASS' (train, pre-pr, prove, agent, health, deploy)"; usage; }
MAX_WAIT=$(class_bound wait "$CLASS" "$MAX_WAIT")
MAX_HOLD=$(class_bound hold "$CLASS" "$MAX_HOLD")
for v in "$MAX_WAIT" "$MAX_HOLD"; do case "$v" in ''|*[!0-9]*) say "bounds must be whole seconds, got '$v'"; usage ;; esac; done

# --- pass-through ------------------------------------------------------------------------
if [ "${OPENWOP_HEAVY_SLOT:-on}" = off ]; then
  say "OPENWOP_HEAVY_SLOT=off: running $OWNER without the slot"
  exec "$@"
fi
check_isolation
if held_by_ancestor; then
  say "already inside the slot held by $(owner_field owner | grep . || echo 'a beside job') (pid $(owner_pid | grep . || echo "${OPENWOP_HEAVY_HELD:-?}")): running $OWNER directly"
  history_row nested 0 "" "" 0 "" ""
  # The holder found by ancestry may not have exported it (an outer hold taken
  # by another slot script, or a scrubbed env), and a command that checks it
  # (break-it.mjs --exec) then refused although it ran inside the slot. Export
  # the holder that was found, so a nested command sees what a direct one sees.
  export OPENWOP_HEAVY_HELD="$NESTED_HOLDER"
  exec "$@"
fi
if [ "$CLASS" = deploy ]; then
  # ADR 1232 D1: a deploy never waits behind tests. Its only queue is the
  # per-target release-bus lease (ADR 0991 D9) that deploy.sh takes.
  say "class deploy runs outside the heavy slot (ADR 1232 D1): running $OWNER now; it serialises per target on the release bus"
  t0=$(now); "$@"; rc=$?
  history_row unslotted 0 $(( $(now) - t0 )) "$rc" 0 "$(load1)" ""
  exit "$rc"
fi

# --- acquire --------------------------------------------------------------------------------
case "$SLOT_DIR" in /*) ;; *) die "slot dir must be absolute: $SLOT_DIR" 69 ;; esac
mkdir -p "$QUEUE_DIR" "$STATE_DIR" 2>/dev/null || die "cannot create $QUEUE_DIR or $STATE_DIR" 69
mkdir -p "$(dirname "$SLOT_DIR")" 2>/dev/null || die "cannot create $(dirname "$SLOT_DIR")" 69

TICKET="$QUEUE_DIR/$(now)-$$"
tag=""; [ "$LIGHT" = 1 ] && tag=" [light]"
printf '%s waiting since %s class=%s aged=fifo%s\n' "$OWNER" "$(utc)" "$CLASS" "$tag" > "$TICKET"
release_ticket() { [ -n "$TICKET" ] && rm -f "$TICKET"; TICKET=""; }
trap 'release_ticket' EXIT

# Beside admission (ADR 1232 D5): may this waiter run next to the holder now?
beside_ok() { [ "$BESIDE" = on ] && beside_room; }
# The rule itself, whatever the switch says: the shadow asks it while BESIDE is off.
beside_room() {
  [ "$LIGHT" = 1 ] || return 1
  case "$CLASS" in pre-pr|agent) ;; *) return 1 ;; esac
  [ "$(pressure_level)" = 1 ] || return 1
  [ -r "$LOAD_FILE" ] || return 1
  local n peak cores
  n=$(wc -l < "$LOAD_FILE" | tr -d ' ')
  [ "$n" -ge "$BESIDE_MIN_SAMPLES" ] || return 1
  peak=$(tail -n "$BESIDE_MIN_SAMPLES" "$LOAD_FILE" | sort -n | tail -1)
  cores=$(ncpu)
  awk -v p="$peak" -v c="$cores" -v pct="$BESIDE_LOAD_PCT" 'BEGIN { exit !((p + 1) * 100 <= c * pct) }'
}
take_beside() {
  if [ -d "$BESIDE_DIR" ]; then
    local bp; bp=$(sed -n 's/^pid=//p' "$BESIDE_DIR/owner" 2>/dev/null | head -1)
    if [ -n "$bp" ] && kill -0 "$bp" 2>/dev/null; then return 1; fi
    [ -z "$bp" ] && [ $(( $(now) - $(mtime "$BESIDE_DIR") )) -lt "$ORPHAN_S" ] && return 1
    rm -rf "$BESIDE_DIR"
  fi
  mkdir "$BESIDE_DIR" 2>/dev/null || return 1
  printf 'owner=%s\npid=%s\nclass=%s\nstarted=%s\n' "$OWNER" "$$" "$CLASS" "$(utc)" > "$BESIDE_DIR/owner"
}

START=$(now)
waited_for=""
last_poll=$START
stale_seen_since=""; stale_seen_id=""
BESIDE_RUN=0
SHADOW_AT=""; SHADOW_SAVED=0   # beside shadow (ADR 1253 D5): see the header
shadow_settle() { [ -z "$SHADOW_AT" ] || SHADOW_SAVED=$(( $(now) - SHADOW_AT )); }
aged_hold_said=0
while :; do
  t=$(now)
  # A gap far longer than a poll means this waiter was asleep (a laptop lid):
  # whatever it saw before is not evidence of a dead holder.
  if [ $(( t - last_poll )) -gt $(( POLL * 3 + 30 )) ]; then stale_seen_since=""; stale_seen_id=""; fi
  last_poll=$t

  case "$(slot_state)" in
    dead) replace_slot "$(slot_identity)" "holder not running" ;;
    lease)
      id=$(slot_identity)
      if [ "$id" != "$stale_seen_id" ]; then stale_seen_id=$id; stale_seen_since=$t; fi
      if [ $(( t - stale_seen_since )) -ge "$LEASE_TTL_S" ]; then
        replace_slot "$id" "lease not renewed for over $(( LEASE_TTL_S * 2 ))s"
        stale_seen_since=""; stale_seen_id=""
      fi ;;
    *) stale_seen_since=""; stale_seen_id="" ;;
  esac
  # Drop tickets whose waiter is gone. A SIGKILLed waiter leaves its ticket behind,
  # and fairness reads the first ticket, so one dead ticket would block the machine
  # forever (measured 2026-11-28: a killed train parked a release for 2h).
  prune_dead_tickets
  if [ ! -d "$SLOT_DIR" ] && swap_ok && ! foreign_holder >/dev/null \
     && [ "$(next_ticket)" = "$(basename "$TICKET")" ]; then
    if mkdir "$SLOT_DIR" 2>/dev/null; then
      # The fencing token: a counter plus our pid, unique even if two writers race.
      n=$(cat "$STATE_DIR/token" 2>/dev/null); case "$n" in ''|*[!0-9]*) n=0 ;; esac
      n=$((n + 1)); echo "$n" > "$STATE_DIR/token" 2>/dev/null
      TOKEN="$n.$$"
      deadline=0; [ "$MAX_HOLD" != 0 ] && deadline=$(( $(now) + MAX_HOLD ))
      printf '%s %s\n' "$(now)" "$TOKEN" > "$LEASE_FILE"
      printf 'owner=%s\npid=%s\nhost=%s\nstarted=%s\nclass=%s\nlight=%s\ntoken=%s\nprotocol=%s\ndeadline=%s\ncommand=%s\n' \
        "$OWNER" "$$" "$(host_name)" "$(utc)" "$CLASS" "$LIGHT" "$TOKEN" "$HEAVY_PROTOCOL" "$deadline" "$*" > "$OWNER_FILE"
      # The holder is no longer waiting: its ticket would only skew the order.
      release_ticket
      break
    fi
  fi
  if [ -d "$SLOT_DIR" ] && slot_live && beside_ok && take_beside; then
    BESIDE_RUN=1; release_ticket; break
  fi
  if [ "$BESIDE" != on ] && [ -z "$SHADOW_AT" ] && [ -d "$SLOT_DIR" ] && slot_live && beside_room; then SHADOW_AT=$(now); fi

  if ! swap_ok; then
    want="memory (pressure level $(pressure_level), free swap $(free_swap_mb) MB < ${MIN_SWAP_MB} MB)"
  elif [ -d "$SLOT_DIR" ] && slot_live; then
    want="holder $(owner_field owner) pid $(owner_pid)"
  elif fh=$(foreign_holder); then
    want="another repo's holder: $fh"
  else
    want="turn in the queue ($CLASS$([ "$LIGHT" = 1 ] && echo ', light'))"
  fi
  if [ "$want" != "$waited_for" ]; then say "waiting for $want"; waited_for="$want"; fi

  # An aged pre-pr/agent waiter keeps its earned turn while only this slot's work
  # is ahead of it (a holder, or an older aged waiter); see the header. Not while
  # an older copy is queued: there the aged are ranked by class, so a stream of
  # aged trains could pass it, and its bound is what stops it. The hold has a
  # CEILING of AGED_WAIT_X x the max wait: what is ahead is NOT always bounded.
  # A stopped (SIGSTOP, Ctrl-Z) or pid-reused ticket is never pruned and stays
  # next forever, and a lease-less (older copy) or --max-hold 0 holder never
  # expires. A progress check per ticket would need every copy to refresh its
  # ticket, which old copies do not; a ceiling needs nothing from anyone.
  held_cap=$(( MAX_WAIT * AGED_WAIT_X ))
  case "$CLASS:$want" in
    pre-pr:holder\ *|pre-pr:turn\ *|agent:holder\ *|agent:turn\ *)
      if [ $(( $(now) - START )) -ge "$STARVE_S" ] && [ $(( $(now) - START )) -lt "$held_cap" ] && aged_fifo_agreed; then
        if [ "$aged_hold_said" = 0 ]; then say "past ${STARVE_S}s: aged, so the ${MAX_WAIT}s max wait is held (up to ${held_cap}s) while only this slot's work is ahead"; aged_hold_said=1; fi
        sleep "$POLL"; continue
      fi ;;
  esac
  if [ "$MAX_WAIT" != "0" ] && [ $(( $(now) - START )) -ge "$MAX_WAIT" ]; then
    [ "$aged_hold_said" = 1 ] && say "the held wait reached its ${held_cap}s ceiling (${AGED_WAIT_X}x the max wait)"
    say "GAVE UP after ${MAX_WAIT}s ($CLASS max wait) waiting for $want — the command did NOT run"
    shadow_settle
    history_row gave-up $(( $(now) - START )) 0 75 0 "$(load1)" ""
    exit 75
  fi
  sleep "$POLL"
done

WAITED=$(( $(now) - START ))
shadow_settle
GRANT_LOAD=$(load1)
if [ "$BESIDE_RUN" = 1 ]; then
  say "acquired BESIDE $(owner_field owner) ($OWNER, $CLASS, light, background priority, waited ${WAITED}s)"
  TOKEN=""
else
  say "acquired ($OWNER, $CLASS$([ "$LIGHT" = 1 ] && echo ', light'), waited ${WAITED}s, max hold ${MAX_HOLD}s)"
fi

# --- run --------------------------------------------------------------------------------------
PRIV=$(mktemp -d "${TMPDIR:-/tmp}/heavy-run.XXXXXX") || die "cannot create a private run dir" 69
CMD_PID=""; SUP_PID=""; WATCH_PID=""
cleanup() {
  [ -n "$SUP_PID" ] && { kill "$SUP_PID" 2>/dev/null; pkill -P "$SUP_PID" 2>/dev/null; }
  [ -n "$WATCH_PID" ] && { kill "$WATCH_PID" 2>/dev/null; pkill -P "$WATCH_PID" 2>/dev/null; }
  if [ "$BESIDE_RUN" = 1 ]; then
    [ "$(sed -n 's/^pid=//p' "$BESIDE_DIR/owner" 2>/dev/null | head -1)" = "$$" ] && rm -rf "$BESIDE_DIR"
  # Only release a slot this process still owns: a replaced holder must never
  # remove its successor's slot (the fencing token, not the pid, decides).
  elif [ -f "$OWNER_FILE" ] && [ "$(owner_field token)" = "$TOKEN" ]; then
    rm -rf "$SLOT_DIR"
  fi
  release_ticket
  rm -rf "$PRIV"
}
on_signal() { # on_signal <exit code>
  trap - INT TERM
  [ -n "$CMD_PID" ] && kill_tree TERM "$CMD_PID"
  [ -n "$CMD_PID" ] && wait "$CMD_PID" 2>/dev/null
  history_row ran "$WAITED" $(( $(now) - START - WAITED )) "$1" "$BESIDE_RUN" "$GRANT_LOAD" "${TOKEN:-}"
  cleanup
  trap - EXIT
  exit "$1"
}
trap 'cleanup' EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

if [ "$BESIDE_RUN" = 1 ]; then
  if command -v taskpolicy >/dev/null 2>&1; then PRIO=(taskpolicy -b); else PRIO=(nice -n 15); fi
else
  PRIO=()
fi

export OPENWOP_HEAVY_HELD=$$
# The command may mark a phase that a max hold must not cut (`merging`).
export OPENWOP_HEAVY_PHASE_FILE="$PRIV/phase"
# The command runs in the background so the supervisor can stop its whole tree,
# with this script's stdin handed on (a background job would otherwise get /dev/null).
if { true <&0; } 2>/dev/null; then exec 3<&0; else exec 3</dev/null; fi
"${PRIO[@]+"${PRIO[@]}"}" "$@" 0<&3 3<&- &
CMD_PID=$!
exec 3<&-

# The supervisor: renews the lease, samples load for beside admission, and
# enforces the max hold. It stops the command (and says why in a flag file)
# when the hold runs out or when the slot is no longer ours.
( trap - EXIT INT TERM
  deadline=0; [ "$MAX_HOLD" != 0 ] && deadline=$(( $(now) + MAX_HOLD ))
  while kill -0 "$CMD_PID" 2>/dev/null; do
    sleep "$RENEW_S" </dev/null >/dev/null 2>&1
    kill -0 "$CMD_PID" 2>/dev/null || break
    if [ "$BESIDE_RUN" != 1 ]; then
      if [ "$(owner_field token)" != "$TOKEN" ]; then
        echo lost > "$PRIV/stopped"
        say "LEASE LOST: '$OWNER' no longer owns the slot (now: $(owner_field owner | grep . || echo nobody)); stopping it"
        kill_tree TERM "$CMD_PID"; sleep "$KILL_GRACE_S" </dev/null >/dev/null 2>&1; kill_tree KILL "$CMD_PID"; break
      fi
      printf '%s %s\n' "$(now)" "$TOKEN" > "$LEASE_FILE.$$" && mv "$LEASE_FILE.$$" "$LEASE_FILE"
      l=$(load1); [ -n "$l" ] && { echo "$l" >> "$LOAD_FILE"; tail -n 30 "$LOAD_FILE" > "$LOAD_FILE.$$" && mv "$LOAD_FILE.$$" "$LOAD_FILE"; }
    fi
    if [ "$deadline" != 0 ] && [ "$(now)" -ge "$deadline" ] \
       && [ "$(cat "$PRIV/phase" 2>/dev/null)" = merging ] \
       && { [ "$PHASE_GRACE_S" = 0 ] || [ "$(now)" -lt $(( deadline + PHASE_GRACE_S )) ]; }; then
      [ -n "${deferred:-}" ] || say "MAX HOLD passed for '$OWNER' but it is merging; deferring the stop until it is done (at most ${PHASE_GRACE_S}s)"
      deferred=1
      continue
    fi
    if [ "$deadline" != 0 ] && [ "$(now)" -ge "$deadline" ]; then
      echo expired > "$PRIV/stopped"
      say "MAX HOLD: '$OWNER' ($CLASS) held the slot for ${MAX_HOLD}s; stopping it (TERM, then KILL after ${KILL_GRACE_S}s)"
      kill_tree TERM "$CMD_PID"; sleep "$KILL_GRACE_S" </dev/null >/dev/null 2>&1
      kill -0 "$CMD_PID" 2>/dev/null && kill_tree KILL "$CMD_PID"
      break
    fi
  done ) </dev/null >/dev/null &
SUP_PID=$!

# A light job that runs long is not light, and it was served before heavy jobs of
# its class to get here. The watcher's own sleep writes nowhere, so a caller
# reading this script's stderr through a pipe is never held open by it.
if [ "$LIGHT" = 1 ]; then
  ( sleep "$LIGHT_MAX_S" </dev/null >/dev/null 2>&1
    say "WARNING: '$OWNER' was queued as --light but is still running after ${LIGHT_MAX_S}s; it is not light, drop --light for it" ) &
  WATCH_PID=$!
fi

RUN_START=$(now)
wait "$CMD_PID"; rc=$?
# `wait` returns early when a trapped signal arrives; on_signal handles that path.
CMD_PID=""
outcome=ran
case "$(cat "$PRIV/stopped" 2>/dev/null)" in
  expired) outcome=expired; rc=124 ;;
  lost) outcome=lost; rc=124 ;;
esac
HELD=$(( $(now) - RUN_START ))
if [ "$LIGHT" = 1 ] && [ "$HELD" -ge "$LIGHT_MAX_S" ]; then
  say "WARNING: '$OWNER' ran ${HELD}s as --light (bound ${LIGHT_MAX_S}s); it is not light"
fi
history_row "$outcome" "$WAITED" "$HELD" "$rc" "$BESIDE_RUN" "$GRANT_LOAD" "${TOKEN:-}"
say "released ($OWNER, $outcome, exit $rc, ran $(( $(now) - START ))s including wait)"
exit "$rc"
