#!/usr/bin/env bash
# Behaviour test for scripts/heavy.sh (ADR 1166 D2, ADR 1232: the machine-wide
# slot and its scheduler). CANONICAL COPY, like heavy.sh: vendored copies must
# match it byte for byte (scripts/check-heavy-canonical.sh).
#
# The slot exists because two heavy steps at once turn real work into false
# reds, so the things that matter are exactly the ones a happy-path test would
# miss: does a second step WAIT, does a waiting step ever run when told to give
# up, is a crashed or wedged holder replaced, is the order the classes promise
# the order the machine serves, and is the command's exit code passed through.
#
# ISOLATION (ADR 1232 D4). Every path heavy.sh touches points into this test's
# temp dir: slot, queue, state, history, foreign slots. heavy.sh refuses a
# half-isolated slot, and arm 22 proves it. MEASURED 2026-12-03: kicktodo's stale
# copy of this file read the host's real memory state and hung 1 h 50 m inside
# the real slot. A hard watchdog now ends a hung run in minutes, red.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/heavy-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }

# HARD WATCHDOG: a hang must fail loud, never hold the gate (or the machine's slot).
WATCHDOG_S="${OPENWOP_HEAVY_TEST_TIMEOUT_S:-600}"
TEST_PID=$$
( sleep "$WATCHDOG_S" </dev/null >/dev/null 2>&1
  printf '\n  \033[31m✗\033[0m heavy.sh test TIMED OUT after %ss — a hang, not a slow machine; killing it\n' "$WATCHDOG_S" >&2
  me=$(exec sh -c 'echo $PPID')   # this watchdog subshell (no $BASHPID in bash 3.2)
  kids() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do [ "$c" = "$me" ] || { kids "$c"; echo "$c"; }; done; }
  # shellcheck disable=SC2046
  kill -KILL $(kids "$TEST_PID") "$TEST_PID" 2>/dev/null ) &
WATCHDOG=$!
disown "$WATCHDOG" 2>/dev/null   # no "Terminated" job notice when the EXIT trap stops it
trap 'kill "$WATCHDOG" 2>/dev/null; pkill -P "$WATCHDOG" 2>/dev/null; rm -rf "$TMP"' EXIT

HEAVY="$ROOT/scripts/heavy.sh"
export OPENWOP_HEAVY_SLOT_DIR="$TMP/slot"
export OPENWOP_HEAVY_QUEUE_DIR="$TMP/queue"
export OPENWOP_HEAVY_STATE_DIR="$TMP/state"
export OPENWOP_HEAVY_HISTORY="$TMP/state/history.tsv"
# Hermetic foreign slots: a real CasaVoga claim in ~/.heavy-slot must not stall
# these arms. The foreign-slot arm sets its own.
export OPENWOP_HEAVY_FOREIGN_SLOTS="$TMP/foreign-none"
export OPENWOP_HEAVY_POLL=1       # 1 s polls keep the test short
for v in $(env | sed -n 's/^\(OPENWOP_HEAVY_[A-Z0-9_]*\)=.*/\1/p'); do
  case "$v" in OPENWOP_HEAVY_SLOT_DIR|OPENWOP_HEAVY_QUEUE_DIR|OPENWOP_HEAVY_STATE_DIR|OPENWOP_HEAVY_HISTORY|OPENWOP_HEAVY_FOREIGN_SLOTS|OPENWOP_HEAVY_POLL) ;; *) unset "$v" ;; esac
done
# Hermetic memory: the machine's real pressure must not decide these arms. Unpinned,
# a gate run while the kernel reads 2 (warn) waited forever on arm 1 (train of
# 2026-11-30, 51 min, holding the machine-wide slot). Arms that test the pressure
# gate set their own level below.
export OPENWOP_HEAVY_PRESSURE_LEVEL=1
HIST="$OPENWOP_HEAVY_HISTORY"

echo "heavy.sh: the slot serialises, schedules by class, survives a crash or a wedge, and never silently skips"

waitfor_tickets() { # waitfor_tickets <n>: until n waiters have queued
  local _i; for _i in $(seq 1 60); do
    [ "$(find "$OPENWOP_HEAVY_QUEUE_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')" -ge "$1" ] && return 0; sleep 0.25
  done; return 1
}
waitfor_holder() { # waitfor_holder <owner>
  local _i; for _i in $(seq 1 60); do
    grep -q "^owner=$1\$" "$OPENWOP_HEAVY_SLOT_DIR/owner" 2>/dev/null && return 0; sleep 0.25
  done; return 1
}
waitfor_samples() { # waitfor_samples <n>: until the holder has sampled its load n times
  local _i; for _i in $(seq 1 60); do
    [ "$(wc -l < "$OPENWOP_HEAVY_SLOT_DIR/load" 2>/dev/null | tr -d ' ')" -ge "$1" ] 2>/dev/null && return 0; sleep 0.25
  done; return 1
}
hist_has() { awk -F'\t' -v o="$1" -v r="$2" '$3==o && $6==r {f=1} END {exit !f}' "$HIST" 2>/dev/null; }

# 1. A plain step runs and passes its exit code through.
bash "$HEAVY" t:first -- true 2>/dev/null
[ $? -eq 0 ] && ok "runs a command" || bad "runs a command"
bash "$HEAVY" t:exit -- false 2>/dev/null
[ $? -eq 1 ] && ok "passes the command's exit code (false -> 1)" || bad "passes the command's exit code"
bash "$HEAVY" t:exit7 -- bash -c 'exit 7' 2>/dev/null
[ $? -eq 7 ] && ok "passes an arbitrary exit code (exit 7 -> 7)" || bad "passes an arbitrary exit code"
out=$(printf 'payload\n' | bash "$HEAVY" t:stdin -- cat 2>/dev/null)
[ "$out" = payload ] && ok "the command reads the caller's stdin" || bad "stdin did not reach the command (got '$out')"

# 2. The slot is released after the step, so the next one does not wait.
[ -d "$OPENWOP_HEAVY_SLOT_DIR" ] && bad "slot released after the command" || ok "slot released after the command"

# 3. A second step WAITS for the first. This is the whole point: a slot that
#    does not serialise is worse than none, because it looks like a guard.
start=$(date +%s)
bash "$HEAVY" t:holder -- sleep 3 2>/dev/null &
holder=$!
waitfor_holder t:holder
bash "$HEAVY" t:waiter -- true 2>/dev/null
waited=$(( $(date +%s) - start ))
wait "$holder"
if [ "$waited" -ge 2 ]; then ok "a second step waits for the holder (${waited}s)"; else bad "a second step waits for the holder (only ${waited}s)"; fi

# 4. --max-wait gives up and does NOT run the command.
bash "$HEAVY" t:holder2 -- sleep 4 2>/dev/null &
holder2=$!
waitfor_holder t:holder2
marker="$TMP/must-not-exist"
bash "$HEAVY" --max-wait 1 t:impatient -- touch "$marker" 2>/dev/null
rc=$?
wait "$holder2"
[ "$rc" -eq 75 ] && ok "gives up with exit 75 when the wait is exceeded" || bad "gives up with exit 75 (got $rc)"
[ -e "$marker" ] && bad "the command did NOT run after giving up" || ok "the command did NOT run after giving up"
hist_has t:impatient gave-up && ok "a give-up is written to the history" || bad "no gave-up row in the history"

# 5. A crashed holder is replaced, not waited on forever.
mkdir -p "$OPENWOP_HEAVY_SLOT_DIR"
printf 'owner=dead:crashed\npid=999999\nhost=test\nstarted=2026-01-01T00:00:00Z\ncommand=sleep 999\n' > "$OPENWOP_HEAVY_SLOT_DIR/owner"
bash "$HEAVY" --max-wait 20 t:after-crash -- true 2>"$TMP/crash.err"
[ $? -eq 0 ] && ok "replaces a stale slot whose pid is dead" || bad "replaces a stale slot whose pid is dead"
grep -q "stale slot" "$TMP/crash.err" && ok "says it replaced a stale slot" || bad "says it replaced a stale slot"

# 5b. A slot dir with no owner file: live while fresh (being created), stale once old.
mkdir -p "$OPENWOP_HEAVY_SLOT_DIR"
OPENWOP_HEAVY_ORPHAN_S=60 bash "$HEAVY" --max-wait 1 t:fresh-orphan -- true 2>/dev/null
[ $? -eq 75 ] && ok "a slot being created (no owner yet) is not stolen" || bad "a fresh ownerless slot was stolen"
OPENWOP_HEAVY_ORPHAN_S=1 bash "$HEAVY" --max-wait 10 t:old-orphan -- true 2>/dev/null
[ $? -eq 0 ] && ok "an ownerless slot left by a crash is replaced" || bad "an ownerless slot wedged the queue"
rm -rf "$OPENWOP_HEAVY_SLOT_DIR"

# 6. A live holder is never stolen, even by a waiter that then gives up.
#    The holder runs far longer than the waiter's 1 s, and is stopped here once
#    checked. With `sleep 2` a loaded machine (load 24-46 in a gate) spent the
#    2 s finding the holder and polling, the holder ended by itself, and the
#    test read "not left running" with nothing stolen (KickTodo #202 runs 2, 4).
bash "$HEAVY" t:live -- sleep 60 2>/dev/null &
live=$!
waitfor_holder t:live
bash "$HEAVY" --max-wait 1 t:polite -- true 2>/dev/null
rc=$?
kill -0 "$live" 2>/dev/null && ok "a live holder is left running" || bad "a live holder is left running"
[ "$rc" -eq 75 ] && ok "a live holder is waited on, not stolen" || bad "a live holder is waited on, not stolen"
kill -TERM "$live" 2>/dev/null
wait "$live" 2>/dev/null

# 6b. A dead waiter's ticket must not block the machine.
mkdir -p "$OPENWOP_HEAVY_QUEUE_DIR"
touch "$OPENWOP_HEAVY_QUEUE_DIR/0000000001-999999"
bash "$HEAVY" --max-wait 10 t:after-dead-ticket -- true 2>"$TMP/dead.err"
[ $? -eq 0 ] && ok "a dead waiter's ticket does not block the slot" || bad "a dead waiter's ticket does not block the slot"
[ -e "$OPENWOP_HEAVY_QUEUE_DIR/0000000001-999999" ] && bad "the dead ticket is pruned" || ok "the dead ticket is pruned"

# 7. Memory: below the swap floor it waits; the floor is overridable so the test
#    does not depend on this machine's swap state.
#    A machine with no swap at all (a Linux gate VM) never waits by design
#    (heavy.sh free_swap_mb → "none"), so there the case cannot apply.
if ! sysctl -n vm.swapusage >/dev/null 2>&1 && [ -r /proc/meminfo ] && [ "$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)" = 0 ]; then
  ok "waits for free swap below the floor (n/a: this machine has no swap)"
else
OPENWOP_HEAVY_PRESSURE_LEVEL=none OPENWOP_HEAVY_MIN_SWAP_MB=99999999 bash "$HEAVY" --max-wait 2 t:swap -- true 2>"$TMP/swap.err"
rc=$?
if [ "$rc" -eq 75 ] && grep -q "swap" "$TMP/swap.err"; then ok "waits for free swap below the floor"; else bad "waits for free swap below the floor (rc=$rc)"; fi
fi
OPENWOP_HEAVY_MIN_SWAP_MB=0 bash "$HEAVY" t:swap0 -- true 2>/dev/null
[ $? -eq 0 ] && ok "runs at a zero swap floor" || bad "runs at a zero swap floor"
OPENWOP_HEAVY_PRESSURE_LEVEL=1 OPENWOP_HEAVY_MIN_SWAP_MB=99999999 bash "$HEAVY" --max-wait 2 t:normal -- true 2>/dev/null
[ $? -eq 0 ] && ok "normal kernel memory pressure runs, whatever free swap reads" || bad "normal pressure still waited on the swap floor"
OPENWOP_HEAVY_PRESSURE_LEVEL=4 OPENWOP_HEAVY_MIN_SWAP_MB=0 bash "$HEAVY" --max-wait 2 t:critical -- true 2>"$TMP/crit.err"
rc=$?
if [ "$rc" -eq 75 ] && grep -q "pressure level 4" "$TMP/crit.err"; then ok "critical pressure waits, even at a zero swap floor"; else bad "critical pressure did not wait (rc=$rc)"; fi
OPENWOP_HEAVY_PRESSURE_LEVEL=2 OPENWOP_HEAVY_MIN_SWAP_MB=99999999 bash "$HEAVY" --max-wait 2 t:warn -- true 2>/dev/null
[ $? -eq 0 ] && ok "warn pressure runs the one step (waiting cannot free memory others hold)" || bad "warn pressure waited"
offpath=$(OPENWOP_HEAVY_PRESSURE_LEVEL= PATH=/usr/bin:/bin bash "$HEAVY" --status 2>&1)
case "$offpath" in *"pressure level: "[124]*) true ;; *) false ;; esac \
  && ok "reads the kernel level with /usr/sbin off PATH" || { [ -x /usr/sbin/sysctl ] && sysctl -n kern.memorystatus_vm_pressure_level >/dev/null 2>&1 && bad "pressure unread with /usr/sbin off PATH" || ok "no kernel level on this platform (skip)"; }

# 8. --status reports the holder, its class, its lease and the queue.
bash "$HEAVY" t:status -- sleep 2 2>/dev/null &
sholder=$!
waitfor_holder t:status
out=$(bash "$HEAVY" --status 2>&1)
wait "$sholder"
case "$out" in *"holder: t:status (agent"*) ok "--status names the holder and its class" ;; *) bad "--status names the holder: $out" ;; esac
case "$out" in *"swap free:"*) ok "--status reports swap" ;; *) bad "--status reports swap" ;; esac
case "$out" in *"lease: renewed"*) ok "--status reports the lease" ;; *) bad "--status reports the lease" ;; esac
case "$out" in *"history (last 24 h"*) ok "--status summarises the history" ;; *) bad "--status summarises the history" ;; esac
case "$out" in *"$HOME/.openwop-heavy"*|*"$HOME/.heavy-slot"*) bad "--status under the test env names a REAL path: $out" ;; *) ok "--status under the test env names only the test's paths" ;; esac

# 9. Usage errors never run the command and never take the slot.
bash "$HEAVY" notanowner -- true >/dev/null 2>&1
[ $? -eq 64 ] && ok "refuses an owner without <session>:<step>" || bad "refuses an owner without <session>:<step>"
bash "$HEAVY" t:no-command >/dev/null 2>&1
[ $? -eq 64 ] && ok "refuses a missing command" || bad "refuses a missing command"
bash "$HEAVY" --class bogus t:bogus -- touch "$marker" >/dev/null 2>&1
[ $? -eq 64 ] && [ ! -e "$marker" ] && ok "refuses an unknown class" || bad "an unknown class ran"

# --- light priority, nesting and the opt-out (2026-12-02) --------------------
# 10. Within one class, a light waiter goes before a heavy one that queued first.
order="$TMP/order"; : > "$order"
# Ordering arms hold the slot until a release file appears, so every waiter has
# queued before the choice is made, however slow the machine.
rel="$TMP/release-10"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" t:heavy-w -- sh -c "echo heavy >> '$order'" 2>/dev/null & hw=$!
waitfor_tickets 1; sleep 1.1   # a strictly later ticket second
bash "$HEAVY" --light t:light-w -- sh -c "echo light >> '$order'" 2>/dev/null & lw=$!
waitfor_tickets 2
out=$(bash "$HEAVY" --status 2>&1)
case "$out" in *"light  t:light-w"*) ok "--status marks a light waiter" ;; *) bad "--status marks a light waiter"; printf '%s\n' "$out" ;; esac
case "$out" in *"heavy  t:heavy-w"*) ok "--status marks a heavy waiter" ;; *) bad "--status marks a heavy waiter" ;; esac
touch "$rel"
wait "$h" "$hw" "$lw"
[ "$(paste -sd, "$order")" = "light,heavy" ] && ok "a light waiter is served before an earlier heavy one of its class" \
  || bad "a light waiter is served before an earlier heavy one (order: $(paste -sd, "$order"))"

# 11. Starvation guard: a heavy waiter older than the bound is not jumped.
: > "$order"
export OPENWOP_HEAVY_STARVE_S=2
bash "$HEAVY" t:hold -- sleep 4 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" t:heavy-old -- sh -c "echo heavy >> '$order'" 2>/dev/null & hw=$!
waitfor_tickets 1; sleep 1.1
bash "$HEAVY" --light t:light-late -- sh -c "echo light >> '$order'" 2>/dev/null & lw=$!
wait "$h" "$hw" "$lw"
unset OPENWOP_HEAVY_STARVE_S
[ "$(paste -sd, "$order")" = "heavy,light" ] && ok "a heavy waiter past the starvation bound is not jumped" \
  || bad "a heavy waiter past the starvation bound is not jumped (order: $(paste -sd, "$order"))"

# 12. An untagged ticket (written by an older heavy.sh) is read by its owner name
#     and honoured: old and queued, it holds back a younger light waiter.
sleep 30 & oldp=$!
printf 't:legacy waiting since 2026-01-01T00:00:00Z\n' > "$OPENWOP_HEAVY_QUEUE_DIR/0000000002-$oldp"
bash "$HEAVY" --light --max-wait 2 t:light-vs-legacy -- true 2>/dev/null
rc=$?
kill "$oldp" 2>/dev/null; wait "$oldp" 2>/dev/null; rm -f "$OPENWOP_HEAVY_QUEUE_DIR/0000000002-$oldp"
[ "$rc" -eq 75 ] && ok "an untagged (older heavy.sh) ticket is honoured" || bad "an untagged ticket was jumped (rc=$rc)"

# 13. A light job that overruns its bound says it is not light, and the warning
#     timer never holds the caller's pipe open after the job ends.
start=$(date +%s)
err=$(OPENWOP_HEAVY_LIGHT_MAX_S=1 bash "$HEAVY" --light t:slow -- sleep 2 2>&1)
took=$(( $(date +%s) - start ))
case "$err" in *"not light"*) ok "a light job past its bound warns that it is not light" ;; *) bad "no not-light warning: $err" ;; esac
start=$(date +%s)
err=$(OPENWOP_HEAVY_LIGHT_MAX_S=40 bash "$HEAVY" --light t:short -- true 2>&1)
took=$(( $(date +%s) - start ))
# Bounds are coarse on purpose (background QoS on a loaded Mac is slow): held,
# the caller would wait the full 40 s.
[ "$took" -lt 25 ] && ok "the warning timer does not hold the caller's pipe (${took}s)" || bad "the caller waited ${took}s on the warning timer"
err=$(bash "$HEAVY" --light t:quick -- true 2>&1)
case "$err" in *"not light"*) bad "a quick light job warned" ;; *) ok "a quick light job does not warn" ;; esac
start=$(date +%s)
err=$(OPENWOP_HEAVY_RENEW_S=40 bash "$HEAVY" t:pipe -- true 2>&1)
[ $(( $(date +%s) - start )) -lt 25 ] && ok "the lease supervisor does not hold the caller's pipe" || bad "the caller waited on the supervisor"

# 14. Nesting never deadlocks: a heavy.sh under the holder runs at once, by the
#     exported pid AND (environment scrubbed) by ancestry.
start=$(date +%s)
bash "$HEAVY" --max-wait 5 t:outer -- bash "$HEAVY" --max-wait 3 t:inner -- true 2>"$TMP/nest.err"
rc=$?
# The inner --max-wait 3 is the bound: had it queued behind its own holder it would exit 75.
[ "$rc" -eq 0 ] && ok "a nested heavy.sh under the holder runs at once (no deadlock)" \
  || bad "nested heavy.sh (rc=$rc, $(( $(date +%s) - start ))s)"
grep -q "already inside the slot" "$TMP/nest.err" && ok "says it ran inside the outer slot" || bad "says it ran inside the outer slot"
hist_has t:inner nested && ok "a nested run is written to the history" || bad "no nested row in the history"
bash "$HEAVY" --max-wait 5 t:outer -- env -u OPENWOP_HEAVY_HELD bash "$HEAVY" --max-wait 3 t:scrubbed -- true 2>/dev/null
[ $? -eq 0 ] && ok "nesting is found by ancestry when the env was scrubbed" || bad "a scrubbed-env nested call deadlocked"
held=$(bash "$HEAVY" t:env -- sh -c 'echo "$OPENWOP_HEAVY_HELD"' 2>/dev/null)
case "$held" in ''|*[!0-9]*) bad "the holder exports OPENWOP_HEAVY_HELD (got '$held')" ;; *) ok "the holder exports OPENWOP_HEAVY_HELD=<pid>" ;; esac
# 2026-12-20: a nested run found by ANCESTRY exports the holder too. The outer hold
# here is taken the way heavy-priority.sh takes it (mkdir + owner file, nothing
# exported), and break-it.mjs --exec refused under it: "OPENWOP_HEAVY_HELD is unset".
cat > "$TMP/prio-hold.sh" <<'PRIO'
mkdir "$OPENWOP_HEAVY_SLOT_DIR" || exit 9
printf 'owner=prio:outer\npid=%s\n' "$$" > "$OPENWOP_HEAVY_SLOT_DIR/owner"
echo "holder=$$"
env -u OPENWOP_HEAVY_HELD bash "$1" --max-wait 3 t:under-prio -- sh -c 'echo "inner=${OPENWOP_HEAVY_HELD:-unset}"'
rc=$?; rm -rf "$OPENWOP_HEAVY_SLOT_DIR"; exit "$rc"
PRIO
out=$(env -u OPENWOP_HEAVY_HELD bash "$TMP/prio-hold.sh" "$HEAVY" 2>/dev/null); rc=$?
hp=$(printf '%s\n' "$out" | sed -n 's/^holder=//p'); ip=$(printf '%s\n' "$out" | sed -n 's/^inner=//p')
[ "$rc" -eq 0 ] && [ -n "$hp" ] && [ "$ip" = "$hp" ] && ok "a nested run under a holder that exported nothing gets OPENWOP_HEAVY_HELD=<holder pid>" \
  || bad "nested-by-ancestry run did not export the holder (rc=$rc, holder='$hp', inner='$ip')"
out=$(bash "$HEAVY" --max-wait 5 t:outer -- env -u OPENWOP_HEAVY_HELD bash "$HEAVY" --max-wait 3 t:scrubbed2 -- sh -c 'echo "inner=${OPENWOP_HEAVY_HELD:-unset}"' 2>/dev/null)
case "$out" in inner=unset|inner=|'') bad "a scrubbed-env nested run did not get OPENWOP_HEAVY_HELD back (got '$out')" ;; inner=*) ok "a scrubbed-env nested run gets OPENWOP_HEAVY_HELD back" ;; *) bad "unexpected output '$out'" ;; esac
bash "$HEAVY" t:hold -- sleep 3 2>/dev/null & h=$!
waitfor_holder t:hold
OPENWOP_HEAVY_HELD=999999 bash "$HEAVY" --max-wait 1 t:forged -- true 2>/dev/null
rc=$?
wait "$h"
[ "$rc" -eq 75 ] && ok "a stale OPENWOP_HEAVY_HELD does not bypass a live holder" || bad "a stale OPENWOP_HEAVY_HELD bypassed the holder (rc=$rc)"

# 15. OPENWOP_HEAVY_SLOT=off runs at once, takes nothing, queues nothing.
bash "$HEAVY" t:hold -- sleep 3 2>/dev/null & h=$!
waitfor_holder t:hold
OPENWOP_HEAVY_SLOT=off bash "$HEAVY" --max-wait 1 t:off -- sh -c 'exit 3' 2>/dev/null
rc=$?
n=$(find "$OPENWOP_HEAVY_QUEUE_DIR" -type f | wc -l | tr -d ' ')
wait "$h"
[ "$rc" -eq 3 ] && ok "OPENWOP_HEAVY_SLOT=off runs the command at once (exit passed through)" || bad "OPENWOP_HEAVY_SLOT=off (rc=$rc)"
[ "$n" -eq 0 ] && ok "OPENWOP_HEAVY_SLOT=off queues no ticket" || bad "OPENWOP_HEAVY_SLOT=off queued $n ticket(s)"

# 15b. Another repo's live claim in a foreign slot dir is waited for, in each
#      format it may use; a dead one, or one held by our own ancestor, is not.
FS="$TMP/foreign"; mkdir -p "$FS"
sleep 30 & fpid=$!
printf '%s\n' "$fpid" > "$FS/pid"; echo "casavoga:train pid $fpid since now" > "$FS/owner"
marker="$TMP/foreign-ran"
OPENWOP_HEAVY_FOREIGN_SLOTS="$FS" bash "$HEAVY" --max-wait 2 t:foreign -- touch "$marker" 2>"$TMP/foreign.err"
rc=$?
[ "$rc" -eq 75 ] && [ ! -e "$marker" ] && ok "a live foreign claim (pid file) is waited for" || bad "foreign pid-file claim (rc=$rc)"
grep -q "another repo's holder: casavoga:train" "$TMP/foreign.err" && ok "the wait names the foreign holder" || bad "the wait did not name the foreign holder: $(cat "$TMP/foreign.err")"
rm -f "$FS/pid"; printf 'owner=x:y\npid=%s\n' "$fpid" > "$FS/owner"
OPENWOP_HEAVY_FOREIGN_SLOTS="$FS" bash "$HEAVY" --max-wait 2 t:foreign2 -- touch "$marker" 2>/dev/null
[ "$?" -eq 75 ] && [ ! -e "$marker" ] && ok "a live foreign claim (pid= line) is waited for" || bad "foreign pid= claim"
kill "$fpid" 2>/dev/null; wait "$fpid" 2>/dev/null
OPENWOP_HEAVY_FOREIGN_SLOTS="$FS" bash "$HEAVY" --max-wait 3 t:foreign3 -- touch "$marker" 2>/dev/null
[ "$?" -eq 0 ] && [ -e "$marker" ] && ok "a dead foreign claim does not block" || bad "a dead foreign claim blocked"
rm -f "$marker"
FS2="$TMP/foreign-self"; mkdir -p "$FS2"
out=$(OPENWOP_HEAVY_FOREIGN_SLOTS="$FS2" bash -c 'echo $$ > "$1/pid"; exec bash "$2" --max-wait 3 t:self -- touch "$3"' _ "$FS2" "$HEAVY" "$marker" 2>&1)
[ -e "$marker" ] && ok "a foreign claim held by our own ancestor is not waited for" || bad "waited on its own ancestor's foreign claim: $out"

# 16. ci.sh takes the slot itself, once: run its heavy block as a mini gate. A
#     vendoring repo whose ci.sh never calls heavy.sh skips this arm; one that
#     calls it must carry the block.
if grep -q 'heavy\.sh' "$ROOT/scripts/ci.sh" 2>/dev/null; then
  FAKE="$TMP/fake-ci"; mkdir -p "$FAKE/scripts"; cp "$HEAVY" "$FAKE/scripts/heavy.sh"
  { printf '#!/usr/bin/env bash\nROOT="$(cd "$(dirname "$0")/.." && pwd)"; QUICK="${OPENWOP_CI_QUICK:-0}"\n'
    sed -n '/^# >>> heavy slot/,/^# <<< heavy slot/p' "$ROOT/scripts/ci.sh"
    printf 'echo "gate-ran held=${OPENWOP_HEAVY_HELD:-none}"\n'; } > "$FAKE/scripts/ci.sh"
  grep -q 'exec bash "$ROOT/scripts/heavy.sh"' "$FAKE/scripts/ci.sh" && ok "ci.sh's heavy-slot block was found" || bad "ci.sh's heavy-slot block was NOT found"
  out=$(env -u OPENWOP_CI_HEAVY_DONE -u OPENWOP_CI_QUICK bash "$FAKE/scripts/ci.sh" 2>&1)
  case "$out" in *"gate-ran held="[0-9]*) ok "ci.sh re-execs itself under heavy.sh" ;; *) bad "ci.sh did not take the slot: $out" ;; esac
  case "$out" in *"(fake-ci:ci, pre-pr"*) ok "ci.sh names its step <worktree>:ci, class pre-pr" ;; *) bad "ci.sh step name/class: $out" ;; esac
  # The self-tests also run INSIDE `npm run ci:quick`, which exports
  # OPENWOP_CI_QUICK=1. The fake runs above clear it (it leaked in and named the
  # full-gate step `ci-quick`, failing the case above); this one sets it on purpose.
  out=$(env -u OPENWOP_CI_HEAVY_DONE OPENWOP_CI_QUICK=1 bash "$FAKE/scripts/ci.sh" 2>&1)
  case "$out" in *"(fake-ci:ci-quick, pre-pr"*) ok "ci:quick names its step <worktree>:ci-quick" ;; *) bad "ci:quick step name/class: $out" ;; esac
  out=$(env -u OPENWOP_CI_HEAVY_DONE -u OPENWOP_CI_QUICK OPENWOP_HEAVY_MAX_WAIT=3 bash "$HEAVY" t:train -- bash "$FAKE/scripts/ci.sh" 2>&1)
  case "$out" in *"already inside the slot"*"gate-ran held="[0-9]*) ok "a gate under a train's slot does not acquire twice" ;; *) bad "train -> ci.sh: $out" ;; esac
  out=$(env -u OPENWOP_CI_HEAVY_DONE -u OPENWOP_CI_QUICK OPENWOP_HEAVY_SLOT=off bash "$FAKE/scripts/ci.sh" 2>&1)
  [ "$out" = "gate-ran held=none" ] && ok "OPENWOP_HEAVY_SLOT=off: ci.sh never calls heavy.sh" || bad "OPENWOP_HEAVY_SLOT=off ci.sh: $out"
else
  ok "this repo's ci.sh does not call heavy.sh (skip the ci.sh arm)"
fi

# --- ADR 1232: classes, bounds, lease, history, isolation, beside ---------------
# 17. Classes: a train beats a pre-PR check beats an agent run beats a main-health
#     check, whatever order they queued in.
: > "$order"
rel="$TMP/release-17"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" drain:repo:main-health -- sh -c "echo health >> '$order'" 2>/dev/null & p1=$!
bash "$HEAVY" t:agent-run -- sh -c "echo agent >> '$order'" 2>/dev/null & p2=$!
bash "$HEAVY" wt:ci -- sh -c "echo pre-pr >> '$order'" 2>/dev/null & p3=$!
bash "$HEAVY" drain:repo -- sh -c "echo train >> '$order'" 2>/dev/null & p4=$!
waitfor_tickets 4; touch "$rel"
wait "$h" "$p1" "$p2" "$p3" "$p4"
[ "$(paste -sd, "$order")" = "train,pre-pr,agent,health" ] && ok "served by class: train, pre-pr, agent, health" \
  || bad "class order (got: $(paste -sd, "$order"))"

# 17b. prove (ADR 1237 P4; user decision 2026-12-08): the daemon's speculative
#      proving ranks above agent and below pre-pr, queued in the reverse order.
#      The owner name `*:prove` names the class without --class.
: > "$order"
rel="$TMP/release-17b"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" t:agent-run -- sh -c "echo agent >> '$order'" 2>/dev/null & p1=$!
waitfor_tickets 1
bash "$HEAVY" tracegate-daemon:prove -- sh -c "echo prove >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 2
bash "$HEAVY" wt:ci -- sh -c "echo pre-pr >> '$order'" 2>/dev/null & p3=$!
waitfor_tickets 3
out=$(bash "$HEAVY" --status 2>&1)
touch "$rel"
wait "$h" "$p1" "$p2" "$p3"
[ "$(paste -sd, "$order")" = "pre-pr,prove,agent" ] && ok "prove is served after pre-pr and before an earlier agent run" \
  || bad "prove class order (got: $(paste -sd, "$order"))"
case "$out" in *"[prove]"*) ok "an owner named *:prove queues as class prove" ;; *) bad "*:prove owner class: $out" ;; esac

# 17c. Aging still beats prove: an agent run past the starvation bound goes before a
#      fresh prove, so the new class cannot starve agent work.
: > "$order"
export OPENWOP_HEAVY_STARVE_S=3
rel="$TMP/release-17c"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" t:agent-aged -- sh -c "echo agent >> '$order'" 2>/dev/null & p1=$!
waitfor_tickets 1; sleep 4
bash "$HEAVY" --class prove t:prove-fresh -- sh -c "echo prove >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 2; touch "$rel"
wait "$h" "$p1" "$p2"
unset OPENWOP_HEAVY_STARVE_S
[ "$(paste -sd, "$order")" = "agent,prove" ] && ok "an aged agent run is served before a fresh prove" \
  || bad "a fresh prove beat an aged agent (order: $(paste -sd, "$order"))"

# 17d. prove has its own bounds: it gives up at OPENWOP_HEAVY_MAX_WAIT_PROVE, loudly,
#      and the command does not run (the daemon's next tick re-plans).
bash "$HEAVY" t:hold -- sleep 3 2>/dev/null & h=$!
waitfor_holder t:hold
marker="$TMP/prove-ran"
OPENWOP_HEAVY_MAX_WAIT_PROVE=1 bash "$HEAVY" --class prove t:prove-impatient -- touch "$marker" 2>"$TMP/pw.err"; rc=$?
wait "$h"
[ "$rc" -eq 75 ] && [ ! -e "$marker" ] && grep -q "GAVE UP after 1s (prove max wait)" "$TMP/pw.err" \
  && ok "a prove run gives up at its class's max wait, loudly" || bad "prove max wait (rc=$rc): $(cat "$TMP/pw.err")"

# 18. --light never jumps a higher class (2026-12-03: light agent checks starved trains).
: > "$order"
rel="$TMP/release-18"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" --class train t:the-train -- sh -c "echo train >> '$order'" 2>/dev/null & p1=$!
waitfor_tickets 1; sleep 1.1
bash "$HEAVY" --light t:quick-check -- sh -c "echo light-agent >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 2; touch "$rel"
wait "$h" "$p1" "$p2"
[ "$(paste -sd, "$order")" = "train,light-agent" ] && ok "a light agent run does not jump a waiting train" \
  || bad "a light agent jumped a train (order: $(paste -sd, "$order"))"

# 18b. Mixed versions: while an OLD heavy.sh's ticket (no class=) is queued, the
#      new copy serves by the old rule too (light, then FIFO heavy), so the two
#      copies agree on who is next. Under the new rule the train would go first.
: > "$order"
rel="$TMP/release-18b"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
sleep 300 & oldp=$!
printf 'old:agent waiting since %s\n' "$(date -u +%FT%TZ)" > "$OPENWOP_HEAVY_QUEUE_DIR/$(( $(date +%s) - 5 ))-$oldp"
bash "$HEAVY" drain:repo -- sh -c "echo train >> '$order'" 2>/dev/null & p1=$!
bash "$HEAVY" --light t:quick -- sh -c "echo light >> '$order'; kill $oldp" 2>/dev/null & p2=$!
waitfor_tickets 3; touch "$rel"
wait "$h" "$p1" "$p2"; kill "$oldp" 2>/dev/null; wait "$oldp" 2>/dev/null
[ "$(paste -sd, "$order")" = "light,train" ] && ok "an old-format ticket queued: the old rule serves (light, then heavy FIFO)" \
  || bad "mixed-version order (got: $(paste -sd, "$order"))"

# 19. Age beats class: a main-health check that waited past the bound goes before a fresh train.
: > "$order"
# The holder is released by hand once both have queued, so the train is young
# and the health check old at the moment of choice, however slow the machine.
export OPENWOP_HEAVY_STARVE_S=6
rel="$TMP/release-19"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" drain:r:main-health -- sh -c "echo health >> '$order'" 2>/dev/null & p1=$!
waitfor_tickets 1; sleep 7
bash "$HEAVY" drain:r -- sh -c "echo train >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 2; touch "$rel"
wait "$h" "$p1" "$p2"
unset OPENWOP_HEAVY_STARVE_S
[ "$(paste -sd, "$order")" = "health,train" ] && ok "a starved low class is served before a fresh train" \
  || bad "a starved health check was still jumped (order: $(paste -sd, "$order"))"

# 19b. Aged FIFO (2026-12-07): once trains are aged too, the LONGEST-waiting aged
#      waiter goes first, not the highest class. MEASURED 2026-12-07: aged trains
#      were granted one after another while an older aged pre-pr waited 3 h+ and
#      two agent jobs gave up at their 2 h bound. Red on the class-among-aged rule.
: > "$order"
export OPENWOP_HEAVY_STARVE_S=4
rel="$TMP/release-19b"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" t:agent-old -- sh -c "echo agent >> '$order'" 2>/dev/null & p1=$!
waitfor_tickets 1; sleep 1.1
bash "$HEAVY" --class train t:train-aged -- sh -c "echo train >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 2; sleep 5   # both now past the bound; the agent has waited longer
out=$(bash "$HEAVY" --status 2>&1)
case "$out" in *"FIFO by enqueue time"*) ok "--status describes the aged-FIFO rule" ;; *) bad "--status rule text: $(printf '%s\n' "$out" | grep 'next up')" ;; esac
touch "$rel"
wait "$h" "$p1" "$p2"
unset OPENWOP_HEAVY_STARVE_S
[ "$(paste -sd, "$order")" = "agent,train" ] && ok "among aged waiters the longest-waiting goes first (aged agent before an aged train)" \
  || bad "an aged train beat a longer-aged agent (order: $(paste -sd, "$order"))"

# 19c. Below the age bound class still rules: a young train beats an earlier young agent.
: > "$order"
rel="$TMP/release-19c"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
bash "$HEAVY" t:agent-young -- sh -c "echo agent >> '$order'" 2>/dev/null & p1=$!
waitfor_tickets 1; sleep 1.1
bash "$HEAVY" --class train t:train-young -- sh -c "echo train >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 2; touch "$rel"
wait "$h" "$p1" "$p2"
[ "$(paste -sd, "$order")" = "train,agent" ] && ok "a young train still beats an earlier young agent" \
  || bad "young class order (order: $(paste -sd, "$order"))"

# 19d. Mixed versions: while a pre-2026-12-07 ticket (class=, no aged=fifo) is
#      queued, the aged are ranked by class as before, so both copies agree on who
#      is next (otherwise each waits for the other with the slot free).
: > "$order"
export OPENWOP_HEAVY_STARVE_S=4
rel="$TMP/release-19d"; rm -f "$rel"
bash "$HEAVY" t:hold -- sh -c "while [ ! -e '$rel' ]; do sleep 0.2; done" 2>/dev/null & h=$!
waitfor_holder t:hold
sleep 300 & oldp=$!
printf 'old:main-health waiting since %s class=health\n' "$(date -u +%FT%TZ)" > "$OPENWOP_HEAVY_QUEUE_DIR/$(date +%s)-$oldp"
bash "$HEAVY" t:agent-old -- sh -c "echo agent >> '$order'; kill $oldp" 2>/dev/null & p1=$!
waitfor_tickets 2; sleep 1.1
bash "$HEAVY" --class train t:train-aged -- sh -c "echo train >> '$order'" 2>/dev/null & p2=$!
waitfor_tickets 3; sleep 5
touch "$rel"
wait "$h" "$p1" "$p2"; kill "$oldp" 2>/dev/null; wait "$oldp" 2>/dev/null
unset OPENWOP_HEAVY_STARVE_S
[ "$(paste -sd, "$order")" = "train,agent" ] && ok "a pre-12-07 ticket queued: the aged are ranked by class, as that copy ranks them" \
  || bad "mixed-version aged order (got: $(paste -sd, "$order"))"

# 19e. An aged agent waiter does not give up while only this slot's holder is
#      ahead of it; its max wait still applies before it ages (arm 20).
export OPENWOP_HEAVY_STARVE_S=1
bash "$HEAVY" t:hold -- sleep 5 2>/dev/null & h=$!
waitfor_holder t:hold
marker="$TMP/aged-agent-ran"
OPENWOP_HEAVY_MAX_WAIT_AGENT=2 OPENWOP_HEAVY_AGED_WAIT_X=10 bash "$HEAVY" t:agent-aged-patient -- touch "$marker" 2>"$TMP/aged.err"
rc=$?
wait "$h"
unset OPENWOP_HEAVY_STARVE_S
[ "$rc" -eq 0 ] && [ -e "$marker" ] && grep -q "aged, so the 2s max wait is held" "$TMP/aged.err" \
  && ok "an aged agent waiter keeps its turn past its max wait behind a holder" || bad "aged agent gave up (rc=$rc): $(cat "$TMP/aged.err")"

# 19f/19g. The held wait has a CEILING (AGED_WAIT_X x max wait, default 3): what
#      is ahead is not always bounded. Each waiter runs under a 25 s cap here, so
#      a ceiling that is gone fails the arm instead of hanging the suite.
run_capped() { # run_capped <secs> <cmd...>: rc of cmd, or 254 if it had to be killed
  local cap=$1 p i; shift
  "$@" & p=$!
  for i in $(seq 1 $(( cap * 4 ))); do kill -0 "$p" 2>/dev/null || { wait "$p"; return $?; }; sleep 0.25; done
  kill -KILL "$p" 2>/dev/null; pkill -P "$p" 2>/dev/null; wait "$p" 2>/dev/null; return 254
}
# 19f. A live but stuck OLDER ticket (a SIGSTOPped waiter, or a reused pid) is
#      never pruned and stays next: the aged agent behind it gives up at the ceiling.
export OPENWOP_HEAVY_STARVE_S=1
sleep 300 & stuckp=$!
printf 'x:stuck waiting since %s class=agent aged=fifo\n' "$(date -u +%FT%TZ)" > "$OPENWOP_HEAVY_QUEUE_DIR/$(( $(date +%s) - 5 ))-$stuckp"
marker="$TMP/behind-stuck-ran"; start=$(date +%s)
OPENWOP_HEAVY_MAX_WAIT_AGENT=2 run_capped 25 bash "$HEAVY" t:behind-stuck -- touch "$marker" 2>"$TMP/stuck.err"; rc=$?
took=$(( $(date +%s) - start ))
kill "$stuckp" 2>/dev/null; wait "$stuckp" 2>/dev/null; rm -f "$OPENWOP_HEAVY_QUEUE_DIR"/*-"$stuckp"
[ "$rc" -eq 75 ] && [ ! -e "$marker" ] && [ "$took" -ge 6 ] && grep -q "6s ceiling" "$TMP/stuck.err" \
  && ok "an aged waiter behind a stuck live ticket gives up at the held-wait ceiling (exit 75, ${took}s)" \
  || bad "behind a stuck ticket (rc=$rc, ${took}s): $(tail -2 "$TMP/stuck.err")"

# 19g. The same behind a lease-less holder (an older heavy.sh: judged by pid alone, never expires).
sleep 300 & oldh=$!
mkdir -p "$OPENWOP_HEAVY_SLOT_DIR"
printf 'owner=old:holder\npid=%s\nstarted=%s\n' "$oldh" "$(date -u +%FT%TZ)" > "$OPENWOP_HEAVY_SLOT_DIR/owner"
marker="$TMP/behind-leaseless-ran"; start=$(date +%s)
OPENWOP_HEAVY_MAX_WAIT_AGENT=2 run_capped 25 bash "$HEAVY" t:behind-leaseless -- touch "$marker" 2>"$TMP/leaseless.err"; rc=$?
took=$(( $(date +%s) - start ))
kill "$oldh" 2>/dev/null; wait "$oldh" 2>/dev/null; rm -rf "$OPENWOP_HEAVY_SLOT_DIR"
unset OPENWOP_HEAVY_STARVE_S
[ "$rc" -eq 75 ] && [ ! -e "$marker" ] && [ "$took" -ge 6 ] && grep -q "6s ceiling" "$TMP/leaseless.err" \
  && ok "an aged waiter behind a lease-less holder gives up at the held-wait ceiling (exit 75, ${took}s)" \
  || bad "behind a lease-less holder (rc=$rc, ${took}s): $(tail -2 "$TMP/leaseless.err")"

# 20. Max wait is per class: an agent bound of 1 s gives up while a train waits on.
bash "$HEAVY" t:hold -- sleep 3 2>/dev/null & h=$!
waitfor_holder t:hold
marker="$TMP/agent-ran"
OPENWOP_HEAVY_MAX_WAIT_AGENT=1 bash "$HEAVY" t:agent-impatient -- touch "$marker" 2>"$TMP/aw.err"
rc=$?
OPENWOP_HEAVY_MAX_WAIT_AGENT=1 bash "$HEAVY" --class train t:train-patient -- true 2>/dev/null
rc2=$?
wait "$h"
[ "$rc" -eq 75 ] && [ ! -e "$marker" ] && grep -q "GAVE UP after 1s (agent max wait)" "$TMP/aw.err" \
  && ok "an agent run gives up at its class's max wait, loudly" || bad "per-class max wait (rc=$rc): $(cat "$TMP/aw.err")"
[ "$rc2" -eq 0 ] && ok "another class's bound is not applied to a train" || bad "the train used the agent bound (rc=$rc2)"

# 21. Max hold: a holder past its bound is stopped, its whole tree with it, exit 124.
export OPENWOP_HEAVY_RENEW_S=1 OPENWOP_HEAVY_KILL_GRACE_S=1
start=$(date +%s)
bash "$HEAVY" --max-hold 2 t:wedged -- bash -c "sleep 60 & echo \$! > '$TMP/grandchild'; wait" 2>"$TMP/hold.err"
rc=$?
took=$(( $(date +%s) - start ))
gc=$(cat "$TMP/grandchild" 2>/dev/null)
[ "$rc" -eq 124 ] && [ "$took" -le 10 ] && ok "a holder past its max hold is stopped with exit 124 (${took}s)" || bad "max hold (rc=$rc, ${took}s)"
[ -n "$gc" ] && ! kill -0 "$gc" 2>/dev/null && ok "the stopped command's children are stopped too" || bad "a grandchild outlived the max hold (pid $gc)"
grep -q "MAX HOLD" "$TMP/hold.err" && ok "the stop is announced" || bad "the max-hold stop was silent"
[ -d "$OPENWOP_HEAVY_SLOT_DIR" ] && bad "the slot was left held after the stop" || ok "the slot is released after the stop"
hist_has t:wedged expired && ok "the stop is written to the history as expired" || bad "no expired row in the history"
start=$(date +%s)
bash "$HEAVY" --max-hold 1 t:deaf -- bash -c 'trap "" TERM; while :; do sleep 0.2; done' 2>/dev/null
rc=$?
[ "$rc" -eq 124 ] && [ $(( $(date +%s) - start )) -le 10 ] && ok "a command that ignores TERM is KILLed after the grace" || bad "a TERM-deaf command (rc=$rc)"

# 21a. A merge phase is not cut: while OPENWOP_HEAVY_PHASE_FILE reads `merging`
#      a passed max hold is deferred (merge-train.sh writes it), bounded by
#      OPENWOP_HEAVY_PHASE_GRACE_S.
bash "$HEAVY" --max-hold 1 t:train-merge -- bash -c 'echo merging > "$OPENWOP_HEAVY_PHASE_FILE"; sleep 4; : > "$OPENWOP_HEAVY_PHASE_FILE"; echo merged' >"$TMP/merge.out" 2>"$TMP/merge.err"
rc=$?
[ "$rc" -eq 0 ] && grep -q merged "$TMP/merge.out" && ok "a holder past its max hold while merging finishes the merge (rc 0)" \
  || bad "the merge phase was cut (rc=$rc): $(tail -2 "$TMP/merge.err" | tr '\n' ' ')"
grep -q "deferring the stop" "$TMP/merge.err" && ok "  ...and the deferral is announced" || bad "the deferral was silent"
start=$(date +%s)
OPENWOP_HEAVY_PHASE_GRACE_S=2 bash "$HEAVY" --max-hold 1 t:merge-wedged -- bash -c 'echo merging > "$OPENWOP_HEAVY_PHASE_FILE"; sleep 60' 2>/dev/null
rc=$?
[ "$rc" -eq 124 ] && [ $(( $(date +%s) - start )) -le 15 ] && ok "a merge phase that outlives its grace is still stopped (124)" || bad "merge grace bound (rc=$rc)"
mt="$ROOT/scripts/merge-train.sh"
if [ -f "$mt" ]; then
  awk '/echo merging > "\$OPENWOP_HEAVY_PHASE_FILE"/{w=NR} /say "merging #\$pr"/{m=NR} /: > "\$OPENWOP_HEAVY_PHASE_FILE"/{c=NR} END{exit !(w && m && c && w<m && m<c)}' "$mt" \
    && ok "merge-train.sh marks its merge phase for heavy.sh" || bad "merge-train.sh does not mark its merge phase"
fi

# 21b. TERM to heavy.sh stops its command, not just itself, and frees the slot.
bash "$HEAVY" t:signalled -- bash -c "sleep 60 & echo \$! > '$TMP/sig-gc'; wait" 2>/dev/null & sh_pid=$!
waitfor_holder t:signalled; sleep 0.5
kill -TERM "$sh_pid"; wait "$sh_pid"; rc=$?
gc=$(cat "$TMP/sig-gc" 2>/dev/null)
[ "$rc" -eq 143 ] && ok "TERM to the holder exits 143" || bad "TERM to the holder (rc=$rc)"
[ -n "$gc" ] && ! kill -0 "$gc" 2>/dev/null && ok "TERM to the holder stops the command's tree" || bad "the command outlived its holder (pid $gc)"
[ -d "$OPENWOP_HEAVY_SLOT_DIR" ] && bad "the slot stayed held after TERM" || ok "TERM frees the slot"

# 22. Lease: a frozen holder (every process of it stopped) loses the slot after
#     the TTL plus a TTL of the waiter's own watching; when it thaws it stops its
#     command and does NOT remove its successor's slot.
export OPENWOP_HEAVY_LEASE_TTL_S=2
bash "$HEAVY" t:frozen -- sleep 30 2>"$TMP/frozen.err" & fz=$!
waitfor_holder t:frozen; sleep 1
tree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do tree "$c"; echo "$c"; done; }
frozen_pids="$fz $(tree "$fz" | tr '\n' ' ')"
# shellcheck disable=SC2086
kill -STOP $frozen_pids
start=$(date +%s)
bash "$HEAVY" --max-wait 20 t:thief -- sleep 4 2>"$TMP/thief.err" & th=$!
waitfor_holder t:thief
stolen_after=$(( $(date +%s) - start ))
[ "$stolen_after" -ge 2 ] && [ "$stolen_after" -le 12 ] && ok "a frozen holder's slot is replaced after its lease lapses (${stolen_after}s)" \
  || bad "lease replacement after ${stolen_after}s"
# shellcheck disable=SC2086
kill -CONT $frozen_pids
wait "$fz"; rc=$?
[ "$rc" -eq 124 ] && ok "the thawed holder finds its lease lost and exits 124" || bad "thawed holder rc=$rc"
grep -q "LEASE LOST" "$TMP/frozen.err" && ok "the lost lease is announced" || bad "the lost lease was silent"
grep -q '^owner=t:thief$' "$OPENWOP_HEAVY_SLOT_DIR/owner" 2>/dev/null && ok "the old holder did not remove its successor's slot (fencing token)" \
  || bad "the successor's slot is gone after the old holder exited"
wait "$th"; rc=$?
[ "$rc" -eq 0 ] && ok "the successor ran to completion" || bad "the successor (rc=$rc)"
hist_has t:frozen lost && ok "the lost lease is written to the history" || bad "no lost row in the history"
unset OPENWOP_HEAVY_LEASE_TTL_S
# A live holder that renews is never replaced, however long it holds.
bash "$HEAVY" t:renewing -- sleep 6 2>/dev/null & rn=$!
waitfor_holder t:renewing
OPENWOP_HEAVY_LEASE_TTL_S=2 bash "$HEAVY" --max-wait 4 t:hopeful -- true 2>/dev/null
rc=$?
wait "$rn"
[ "$rc" -eq 75 ] && ok "a holder that renews its lease keeps the slot past the TTL" || bad "a renewing holder lost its slot (rc=$rc)"

# 23. Isolation: a half-isolated slot is refused at once, before it can queue
#     behind the real machine (the kicktodo deadlock class).
marker="$TMP/half-ran"
env -u OPENWOP_HEAVY_QUEUE_DIR bash "$HEAVY" --max-wait 2 t:half -- touch "$marker" 2>"$TMP/half.err"
rc=$?
[ "$rc" -eq 64 ] && [ ! -e "$marker" ] && grep -q "half-isolated" "$TMP/half.err" && ok "a half-isolated slot (queue left real) is refused" || bad "half isolation (rc=$rc)"
env -u OPENWOP_HEAVY_FOREIGN_SLOTS bash "$HEAVY" --max-wait 2 t:half2 -- touch "$marker" 2>/dev/null
[ "$?" -eq 64 ] && [ ! -e "$marker" ] && ok "an isolated slot with the real foreign slot is refused" || bad "foreign slots left real"
# The self-test runs INSIDE a real holder (the gate); its own heavy.sh calls must
# run in its own slot at once, never queue behind that holder.
OUTER="$TMP/outer"
start=$(date +%s)
OPENWOP_HEAVY_SLOT_DIR="$OUTER/slot" OPENWOP_HEAVY_QUEUE_DIR="$OUTER/queue" OPENWOP_HEAVY_STATE_DIR="$OUTER/state" \
  OPENWOP_HEAVY_HISTORY="$OUTER/state/h.tsv" bash "$HEAVY" --max-wait 5 gate:ci -- \
  bash "$HEAVY" --max-wait 3 selftest:arm -- true 2>/dev/null
rc=$?
# The inner call's --max-wait 3 is the bound: had it queued behind anything it would exit 75.
[ "$rc" -eq 0 ] && ok "a fully isolated run inside another slot's holder runs at once" || bad "an isolated run inside a holder waited (rc=$rc)"

# 24. Deploys never take the slot (ADR 1232 D1): they run at once beside a holder.
bash "$HEAVY" t:hold -- sleep 60 2>/dev/null & h=$!
waitfor_holder t:hold
start=$(date +%s)
bash "$HEAVY" --max-wait 2 heartbeat:deploy:app -- true 2>"$TMP/dep.err"; rc=$?
bash "$HEAVY" --max-wait 2 --class deploy t:by-flag -- true 2>/dev/null; rc2=$?
took=$(( $(date +%s) - start ))
kill -0 "$h" 2>/dev/null; beside_holder=$?
kill "$h"; wait "$h" 2>/dev/null
[ "$rc" -eq 0 ] && [ "$rc2" -eq 0 ] && [ "$beside_holder" -eq 0 ] && ok "a deploy-class command runs at once beside the holder" || bad "deploy class waited (rc=$rc/$rc2, ${took}s)"
hist_has heartbeat:deploy:app unslotted && ok "an unslotted deploy is written to the history" || bad "no unslotted row"

# 25. Beside (ADR 1232 D5): off by default; on, a light agent job runs beside a
#     holder only while the holder's load history shows room.
export OPENWOP_HEAVY_NCPU=10 OPENWOP_HEAVY_BESIDE_MIN_SAMPLES=2
OPENWOP_HEAVY_LOAD1=1 bash "$HEAVY" --class train t:roomy -- sleep 120 2>/dev/null & h=$!
waitfor_holder t:roomy; waitfor_samples 2
bash "$HEAVY" --light --max-wait 1 t:not-beside -- true 2>/dev/null
[ $? -eq 75 ] && ok "beside is off by default: a light job waits" || bad "a light job ran beside without the opt-in"
# Beside shadow (ADR 1253 D5): with the switch off, the same rule is still asked,
# and the wait a beside run would have removed lands in column 15. It changes
# nothing about who runs: the three waiters below all still give up.
bash "$HEAVY" --light --max-wait 3 t:shadow-light -- true 2>/dev/null
[ $? -eq 75 ] && awk -F'\t' '$3=="t:shadow-light" && $6=="gave-up" && $15>=1 {f=1} END {exit !f}' "$HIST" \
  && ok "beside off, room: a light waiter still waits, and its row records the wait a beside run would have saved" || bad "no beside-shadow seconds on a light waiter with room: $(grep 't:shadow-light' "$HIST")"
bash "$HEAVY" --max-wait 2 t:shadow-heavy -- true 2>/dev/null
awk -F'\t' '$3=="t:shadow-heavy" && $15=="0" {f=1} END {exit !f}' "$HIST" && ok "a heavy waiter has no beside-shadow seconds" || bad "a heavy waiter got shadow seconds: $(grep 't:shadow-heavy' "$HIST")"
OPENWOP_HEAVY_PRESSURE_LEVEL=2 bash "$HEAVY" --light --max-wait 2 t:shadow-warn -- true 2>/dev/null
awk -F'\t' '$3=="t:shadow-warn" && $15=="0" {f=1} END {exit !f}' "$HIST" && ok "under memory pressure a light waiter has no beside-shadow seconds" || bad "shadow seconds under memory pressure: $(grep 't:shadow-warn' "$HIST")"
bash "$HEAVY" --status 2>/dev/null | grep -Eq "beside shadow: [1-9][0-9]* of [0-9]+ waiter" && ok "--status reports the beside shadow" || bad "--status has no beside-shadow line: $(bash "$HEAVY" --status 2>&1 | tail -3)"
start=$(date +%s)
OPENWOP_HEAVY_BESIDE=on bash "$HEAVY" --light --max-wait 3 t:beside -- sh -c 'echo "$OPENWOP_HEAVY_HELD"' >"$TMP/beside.out" 2>"$TMP/beside.err"
rc=$?
[ "$rc" -eq 0 ] && kill -0 "$h" 2>/dev/null && ok "with room, a light agent job runs beside the holder" || bad "beside run (rc=$rc): $(cat "$TMP/beside.err")"
grep -q "acquired BESIDE" "$TMP/beside.err" && ok "a beside run says so" || bad "a beside run was not announced"
awk -F'\t' '$3=="t:beside" && $12==1 {f=1} END {exit !f}' "$HIST" && ok "a beside run is written to the history with beside=1" || bad "no beside row"
OPENWOP_HEAVY_BESIDE=on bash "$HEAVY" --max-wait 1 t:heavy-not-beside -- true 2>/dev/null
[ $? -eq 75 ] && ok "a heavy job never runs beside" || bad "a heavy job ran beside"
OPENWOP_HEAVY_BESIDE=on bash "$HEAVY" --light --class health --max-wait 1 t:health-not-beside -- true 2>/dev/null
[ $? -eq 75 ] && ok "only pre-pr and agent jobs run beside" || bad "a health job ran beside"
OPENWOP_HEAVY_BESIDE=on OPENWOP_HEAVY_PRESSURE_LEVEL=2 bash "$HEAVY" --light --max-wait 1 t:warn-not-beside -- true 2>/dev/null
[ $? -eq 75 ] && ok "nothing runs beside unless memory pressure is normal" || bad "a job ran beside at warn pressure"
kill "$h"; wait "$h" 2>/dev/null
OPENWOP_HEAVY_LOAD1=9 bash "$HEAVY" --class train t:busy -- sleep 120 2>/dev/null & h=$!
waitfor_holder t:busy; waitfor_samples 2
OPENWOP_HEAVY_BESIDE=on bash "$HEAVY" --light --max-wait 1 t:no-room -- true 2>/dev/null
[ $? -eq 75 ] && ok "a holder whose load history shows no room keeps the machine to itself" || bad "a job ran beside a loaded holder"
kill "$h"; wait "$h" 2>/dev/null
unset OPENWOP_HEAVY_NCPU OPENWOP_HEAVY_BESIDE_MIN_SAMPLES OPENWOP_HEAVY_RENEW_S OPENWOP_HEAVY_KILL_GRACE_S

# 26. The history is append-only, one 15-field row per event (the 15th is the
#     beside shadow, ADR 1253 D5), and --history prints it.
bad_rows=$(awk -F'\t' '!/^#/ && NF != 15' "$HIST" | wc -l | tr -d ' ')
[ "$bad_rows" -eq 0 ] && ok "every history row has 15 fields" || bad "$bad_rows history rows are malformed"
[ "$(bash "$HEAVY" --history 3 | wc -l | tr -d ' ')" -eq 3 ] && ok "--history N prints the last N rows" || bad "--history"

# 27. The canonical-copy check (ADR 1232 D6): same bytes pass, drift and a missing copy fail.
CHECK="$ROOT/scripts/check-heavy-canonical.sh"
if [ -f "$CHECK" ]; then
  V="$TMP/vendor"; mkdir -p "$V/scripts"
  cp "$ROOT/scripts/heavy.sh" "$ROOT/scripts/test-heavy.sh" "$CHECK" "$V/scripts/"
  bash "$CHECK" "$V" >/dev/null 2>&1 && ok "a byte-identical vendored copy passes the canonical check" || bad "an identical copy failed the canonical check"
  printf '# drift\n' >> "$V/scripts/heavy.sh"
  out=$(bash "$CHECK" "$V" 2>&1); rc=$?
  [ "$rc" -eq 1 ] && case "$out" in *"heavy.sh"*DRIFT*|*DRIFT*"heavy.sh"*) true ;; *) false ;; esac && ok "a drifted heavy.sh fails the check, named" || bad "drift not caught (rc=$rc): $out"
  cp "$ROOT/scripts/heavy.sh" "$V/scripts/heavy.sh"; rm -f "$V/scripts/test-heavy.sh"
  bash "$CHECK" "$V" >/dev/null 2>&1; [ $? -eq 1 ] && ok "a missing test-heavy.sh fails the check" || bad "a missing copy passed"
else
  bad "scripts/check-heavy-canonical.sh is missing"
fi

echo
if [ "$fail" -eq 0 ]; then echo "heavy.sh: ${pass}/${pass} passed"; else echo "heavy.sh: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
