#!/usr/bin/env bash
# Behaviour test for scripts/deploy-queued.sh (ADR 1232 D1: deploys out of the
# heavy slot).
#
# What must hold: a deploy never waits behind tests (it never calls heavy.sh);
# it waits only for another deploy to the SAME target, on this machine (a local
# lock) and across machines (the ADR 0991 per-target bus lease); it decides what
# ships only AFTER that wait (fetch, re-read live, skip if live, smash hold);
# and its local installs and frontend build run at reduced priority.
#
# Hermetic: a temp git origin + clones, a temp OPENWOP_CFG_DIR, a temp ROOT with
# stubs for the bus, curl, npm and the deploy itself. heavy.sh in that ROOT is a
# tripwire that records any call. Nothing touches ~/.config/openwop or the bus.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/deploy-queued-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
unset OPENWOP_DEPLOY_TARGET_LOCK_HOLDER OPENWOP_DEPLOY_LOCK_DIR OPENWOP_DEPLOY_LOCAL_LOCK OPENWOP_RELEASE_BUS_PARENT OPENWOP_DEPLOY_BUILD_PRIORITY OPENWOP_DEPLOY_VIA_HEAVY_SLOT OPENWOP_RELEASE_BUS GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }

# --- a fake ROOT: the script under test, the real bus/smash helpers, stubs for the rest
R="$TMP/root"; mkdir -p "$R/scripts/lib"
cp "$SRC/scripts/deploy-queued.sh" "$R/scripts/"
cp "$SRC/scripts/lib/smash-deploy-gate.sh" "$SRC/scripts/lib/release-bus.sh" "$SRC/scripts/lib/deploy-target-lock.sh" "$R/scripts/lib/"
for s in prune-logs bus-queue bus-report-issue; do printf '#!/usr/bin/env bash\nexit 0\n' > "$R/scripts/$s.sh"; done
# The release bus: record every call (acquire must name the targets).
export BUS_LOG="$TMP/bus.log"
printf "import fs from 'node:fs';\nfs.appendFileSync(process.env.BUS_LOG, process.argv.slice(2).join(' ') + '\\\\n');\n" > "$R/scripts/lib/release-bus.mjs"
# BUS_REFUSE=<file>: while it exists, an acquire exits 75 like an unattended refusal.
printf "if (process.env.BUS_REFUSE && fs.existsSync(process.env.BUS_REFUSE) && process.argv[2] === 'acquire') process.exit(75);\n" >> "$R/scripts/lib/release-bus.mjs"
# heavy.sh: a TRIPWIRE. A deploy that takes the slot fails this test.
HEAVY_LOG="$TMP/heavy-called"
cat > "$R/scripts/heavy.sh" <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$HEAVY_LOG"
while [ "\$#" -gt 0 ] && [ "\$1" != -- ]; do shift; done; shift
exec "\$@"
EOF

# --- stubs on PATH: curl answers the live commit; npm/npx record their niceness
mkdir -p "$TMP/bin"
printf '#!/usr/bin/env bash\nprintf '"'"'{"status":"ready","build":{"commit":"%%s"}}'"'"' "$(cat "%s")"\n' "$TMP/live" > "$TMP/bin/curl"
for c in npm npx; do
  printf '#!/usr/bin/env bash\necho "%s $(ps -o nice= -p $$ | tr -d " ") $*" >> "%s"\nmkdir -p node_modules && touch node_modules/.package-lock.json\n' "$c" "$TMP/npm.log" > "$TMP/bin/$c"
done
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"

# --- a repo: origin (bare), the working clone, and its -deploy clone
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare -b main "$TMP/origin.git"
W="$TMP/work"; git clone -q "$TMP/origin.git" "$W" 2>/dev/null
commit() { git -C "$W" commit -q --allow-empty -m "$1" && git -C "$W" push -q origin HEAD:main && git -C "$W" rev-parse --short=7 HEAD; }
DIR="$TMP/app"; DD="$DIR-deploy"
C0=$(commit base)
git clone -q "$TMP/origin.git" "$DIR"; git clone -q "$TMP/origin.git" "$DD"
for d in "$DIR" "$DD"; do git -C "$d" remote set-head origin main >/dev/null; done
mkdir -p "$DIR/scripts" "$DD/scripts"
cat > "$DIR/scripts/deploy.env" <<'EOF'
BASE=https://example.test
OPENWOP_DEPLOY_PROJECT=proj
OPENWOP_DEPLOY_SERVICE=svc
OPENWOP_DEPLOY_REGION=us-central1
OPENWOP_DEPLOY_FIREBASE_PROJECT=fbp
OPENWOP_DEPLOY_HOSTING_TARGET=app
EOF
# The deploy is a stub that records what it shipped and the environment it got.
# It runs the REAL deploy.sh's local-lock block first (ADR 1232: deploy.sh takes
# the per-target lock itself; as deploy-queued's child it inherits it).
sed -n '/^    if \[ "\${OPENWOP_DEPLOY_LOCAL_LOCK/,/^    fi$/p' "$SRC/scripts/deploy.sh" > "$TMP/lockblk.sh"
[ -s "$TMP/lockblk.sh" ] || { echo "deploy.sh has no local-lock block"; exit 1; }
cat > "$DD/scripts/deploy.sh" <<EOF
#!/usr/bin/env bash
cancel_owned_builds() { :; }
ROOT="$SRC"; BUS_TARGETS=run:proj/us-central1/svc,hosting:fbp/app
. "$TMP/lockblk.sh" > "$TMP/lock.out" 2>&1
git rev-parse --short=7 HEAD > "$TMP/shipped"
printf 'parent=%s\nprio=%s\nunattended=%s\n' "\${OPENWOP_RELEASE_BUS_PARENT:-}" "\${OPENWOP_DEPLOY_BUILD_PRIORITY:-}" "\${OPENWOP_DEPLOY_UNATTENDED:-}" > "$TMP/deploy-env"
exit "\$(cat "$TMP/deploy-rc" 2>/dev/null || echo 0)"
EOF
echo "$C0" > "$TMP/live"

CFG="$TMP/cfg"; export OPENWOP_CFG_DIR="$CFG"
REP="$CFG/night-reports"; mkdir -p "$REP"
export OPENWOP_DEPLOY_LOCAL_POLL_S=1 OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S=30   # a broken lock fails in 30 s, never hangs an hour
LOCKS="$REP/deploy-target-locks"
RUN_LOCK="$LOCKS/run_proj_us-central1_svc"

dq() { rm -f "$TMP/shipped" "$TMP/deploy-env" "$HEAVY_LOG" "$BUS_LOG"; bash "$R/scripts/deploy-queued.sh" app "$DIR" >"$TMP/dq.out" 2>&1; echo $? > "$TMP/dq.rc"; }
shipped() { cat "$TMP/shipped" 2>/dev/null; }

echo "deploy-queued: a deploy waits only for a deploy to the same target, then decides"

# 1. An owed deploy ships the tip without ever touching the heavy slot.
C1=$(commit "train merge")
dq
[ "$(shipped)" = "$C1" ] && ok "an owed deploy ships the tip" || bad "owed deploy shipped '$(shipped)', want $C1: $(cat "$REP/heartbeat-deploy-app.log")"
[ ! -e "$HEAVY_LOG" ] && ok "the deploy never called heavy.sh" || bad "the deploy took the heavy slot: $(cat "$HEAVY_LOG")"
grep -q "^acquire --id deployq-[^ ]* --kind deploy --targets run:proj/us-central1/svc,hosting:fbp/app" "$BUS_LOG" 2>/dev/null \
  && ok "it queues on the release bus for exactly its own targets" || bad "bus acquire: $(cat "$BUS_LOG" 2>/dev/null)"
grep -q '^parent=deployq-' "$TMP/deploy-env" && ok "deploy.sh is told not to queue behind its own parent's lease" || bad "deploy.sh parent: $(cat "$TMP/deploy-env")"
grep -q '^unattended=1$' "$TMP/deploy-env" && ok "deploy.sh runs UNATTENDED (its bus acquire fails closed)" || bad "deploy.sh unattended: $(cat "$TMP/deploy-env")"
grep -q '^prio=nice$' "$TMP/deploy-env" && ok "deploy.sh's build runs at reduced priority by default" || bad "deploy.sh prio: $(cat "$TMP/deploy-env")"
[ ! -d "$RUN_LOCK" ] && ok "the local target lock is released after the deploy" || bad "the local target lock was left behind"
grep -q "held by our parent .*inheriting it" "$TMP/lock.out" 2>/dev/null \
  && ok "deploy.sh, started by deploy-queued, inherits its parent's target lock" || bad "deploy.sh did not inherit the lock: $(cat "$TMP/lock.out" 2>/dev/null)"
echo "$C1" > "$TMP/live"

# 1b. The bus refuses (unavailable, or the same-target wait hit its bound): nothing
#     ships, and it is "gave up waiting", not a failed deploy (2026-12-21/22 overlaps).
CR=$(commit "refused merge"); touch "$TMP/refuse"
BUS_REFUSE="$TMP/refuse" dq
[ -z "$(shipped)" ] && ok "a refused bus acquire ships nothing" || bad "a refused acquire shipped '$(shipped)'"
[ "$(cat "$TMP/dq.rc")" = 0 ] && grep -q "gave up waiting" "$REP/heartbeat.log" && ! grep -q "	$CR	" "$REP/deploy-failed.tsv" 2>/dev/null \
  && ok "  ...and reads as gave-up-waiting, not a failed deploy" || bad "refusal rc $(cat "$TMP/dq.rc"): $(tail -2 "$REP/heartbeat.log")"
rm -f "$TMP/refuse"
dq
[ "$(shipped)" = "$CR" ] && ok "  ...the next run ships it once the bus clears" || bad "after refusal shipped '$(shipped)', want $CR"
echo "$CR" > "$TMP/live"

# 2. Already live: nothing ships.
dq
[ -z "$(shipped)" ] && grep -q "already live" "$REP/heartbeat.log" && ok "a tip already live ships nothing" || bad "already-live tip shipped '$(shipped)'"

# 3. THE ORDER: a same-target deploy on this machine is waited for, and what ships
#    is decided AFTER the wait. The deploy it waited behind shipped the new tip.
C2=$(commit "another merge")
sleep 300 & lockp=$!
mkdir -p "$RUN_LOCK"; echo "$lockp" > "$RUN_LOCK/pid"; echo "other 2026" > "$RUN_LOCK/owner"
dq_bg_start=$(date +%s)
( dq ) & dqp=$!
sleep 2
kill -0 "$dqp" 2>/dev/null && ok "a live same-target deploy on this machine is waited for" || bad "it did not wait for the same-target lock"
echo "$C2" > "$TMP/live"       # the deploy it waited behind shipped C2
kill "$lockp"; wait "$lockp" 2>/dev/null
wait "$dqp"
[ -z "$(shipped)" ] && grep -q '^ALREADY_LIVE' "$REP/heartbeat-deploy-app.log" \
  && ok "after the wait it re-reads live and ships nothing already live" || bad "after the wait it shipped '$(shipped)'"

# 4. A bounded local wait gives up without failing and without shipping.
C3=$(commit "merge 3")
sleep 300 & lockp=$!
mkdir -p "$RUN_LOCK"; echo "$lockp" > "$RUN_LOCK/pid"
OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S=2 dq
rc=$(cat "$TMP/dq.rc")
kill "$lockp"; wait "$lockp" 2>/dev/null; rm -rf "$RUN_LOCK"
[ "$rc" = 0 ] && [ -z "$(shipped)" ] && grep -q "gave up waiting for another deploy to the same target" "$REP/heartbeat.log" \
  && ok "a bounded wait gives up: nothing ships, nothing is called a failure" || bad "give-up (rc=$rc, shipped '$(shipped)')"
grep -q "^app	" "$REP/deploy-failed.tsv" 2>/dev/null && bad "a give-up was recorded as a deploy failure" || ok "a give-up is not recorded as a deploy failure"

# 5. A dead holder's lock is replaced.
mkdir -p "$RUN_LOCK"; echo 999999 > "$RUN_LOCK/pid"
dq
[ "$(shipped)" = "$C3" ] && ok "a lock whose deploy died is replaced" || bad "a dead lock blocked (shipped '$(shipped)')"
echo "$C3" > "$TMP/live"

# 6. A deploy to a DIFFERENT target is not waited for.
C4=$(commit "merge 4")
sleep 300 & lockp=$!
OTHER="$LOCKS/run_proj_us-central1_other-svc"; mkdir -p "$OTHER"; echo "$lockp" > "$OTHER/pid"
start=$(date +%s)
OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S=5 dq
took=$(( $(date +%s) - start ))
kill "$lockp"; wait "$lockp" 2>/dev/null; rm -rf "$OTHER"
[ "$(shipped)" = "$C4" ] && ! grep -q "waiting for this machine's deploy" "$REP/heartbeat-deploy-app.log" \
  && ok "a deploy to another server does not wait (${took}s)" || bad "different-target wait (${took}s, shipped '$(shipped)')"
echo "$C4" > "$TMP/live"

# 7. A smash hold that appears while the deploy waits is honoured after the wait.
C5=$(commit "merge 5")
sleep 300 & lockp=$!
mkdir -p "$RUN_LOCK"; echo "$lockp" > "$RUN_LOCK/pid"
( dq ) & dqp=$!
sleep 1.5
mkdir -p "$REP/smash-hold"; touch "$REP/smash-hold/app"
kill "$lockp"; wait "$lockp" 2>/dev/null
wait "$dqp"
[ -z "$(shipped)" ] && ok "a smash hold set during the wait stops the deploy" || bad "shipped '$(shipped)' under a smash hold"
rm -f "$REP/smash-hold/app"

# 8. A failed deploy is reported and recorded.
echo 3 > "$TMP/deploy-rc"
dq
rc=$(cat "$TMP/dq.rc"); rm -f "$TMP/deploy-rc"
[ "$rc" = 3 ] && grep -q "^app	$C5	3	" "$REP/deploy-failed.tsv" && ok "a failed deploy exits non-zero and is recorded" || bad "failed deploy (rc=$rc): $(cat "$REP/deploy-failed.tsv" 2>/dev/null)"
dq
grep -q "^app	" "$REP/deploy-failed.tsv" && bad "a later green deploy left the failure row" || ok "a later green deploy clears the failure row"
echo "$C5" > "$TMP/live"

# 9. Installs run at reduced priority (the backend under npm 10.9.8).
C6=$(commit "merge 6")
mkdir -p "$DD/backend/typescript" "$DD/frontend/react"
git -C "$W" checkout -q main 2>/dev/null
mkdir -p "$W/backend/typescript" "$W/frontend/react"
echo '{}' > "$W/backend/typescript/package-lock.json"; echo '{}' > "$W/frontend/react/package-lock.json"
git -C "$W" add -A && git -C "$W" commit -q -m locks && git -C "$W" push -q origin HEAD:main
rm -f "$TMP/npm.log"
dq
# Niceness is relative: the install must run 10 above this test's own (which a
# caller may already have raised, e.g. `nice -n 10 bash test-deploy-queued.sh`).
want=$(( $(ps -o nice= -p $$ | tr -d ' ') + 10 )); [ "$want" -gt 20 ] && want=20
be=$(grep '^npx ' "$TMP/npm.log" 2>/dev/null | head -1); fe=$(grep '^npm ' "$TMP/npm.log" 2>/dev/null | head -1)
case "$be" in "npx $want -y npm@10.9.8 ci"*) ok "the backend install runs niced under npm 10.9.8" ;; *) bad "backend install: '$be' (want nice $want)" ;; esac
case "$fe" in "npm $want ci"*) ok "the frontend install runs niced" ;; *) bad "frontend install: '$fe' (want nice $want)" ;; esac
git -C "$DD" checkout -q --detach origin/main
echo "$(git -C "$W" rev-parse --short=7 HEAD)" > "$TMP/live"

# 10. deploy.sh's own frontend build takes the same priority.
blk=$(sed -n '/^  FE_PRIO=()$/,/^  esac$/p' "$SRC/scripts/deploy.sh")
for want in "nice:nice -n 10" "normal:" "background:$(command -v taskpolicy >/dev/null 2>&1 && echo 'taskpolicy -b' || echo 'nice -n 15')"; do
  got=$(OPENWOP_DEPLOY_BUILD_PRIORITY="${want%%:*}" bash -c "$blk"'
echo "${FE_PRIO[*]-}"')
  [ "$got" = "${want#*:}" ] && ok "deploy.sh priority ${want%%:*} -> '${want#*:}'" || bad "deploy.sh priority ${want%%:*}: got '$got'"
done
grep -q '"${FE_PRIO\[@\]+"${FE_PRIO\[@\]}"}" node "$ROOT/scripts/lib/owned-process.mjs" "$ROOT/frontend/react" npm run build' "$SRC/scripts/deploy.sh" \
  && ok "deploy.sh's frontend build runs under that priority" || bad "deploy.sh's frontend build line does not use FE_PRIO"

# 11. The off switch restores the slot path, as a train-class step.
C7=$(commit "merge 7")
OPENWOP_DEPLOY_VIA_HEAVY_SLOT=1 dq
grep -q -- "--class train heartbeat:deploy-slot:app" "$HEAVY_LOG" 2>/dev/null && [ "$(shipped)" = "$C7" ] \
  && ok "OPENWOP_DEPLOY_VIA_HEAVY_SLOT=1 queues it in the slot again (and still ships)" || bad "off switch: heavy '$(cat "$HEAVY_LOG" 2>/dev/null)', shipped '$(shipped)'"

# 12. A hand-run deploy.sh takes the same lock: it waits behind the heartbeat's
#     (an unrelated live holder) and gives up, bounded, with 75.
sleep 300 & lockp=$!
mkdir -p "$RUN_LOCK"; echo "$lockp" > "$RUN_LOCK/pid"; echo "heartbeat 2026" > "$RUN_LOCK/owner"
out=$(cd "$TMP" && OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S=1 OPENWOP_DEPLOY_TARGET_LOCK_HOLDER="$lockp" bash -c '
  cancel_owned_builds() { :; }; ROOT="$1"; BUS_TARGETS=run:proj/us-central1/svc
  . "$2"; echo "after-lock"' _ "$SRC" "$TMP/lockblk.sh" 2>&1; echo "rc=$?")
kill "$lockp"; wait "$lockp" 2>/dev/null; rm -rf "$RUN_LOCK"
case "$out" in *"waiting for this machine's deploy"*"rc=75") ok "a hand deploy.sh waits for this machine's same-target deploy, then gives up (75)" ;;
  *) bad "hand deploy.sh vs a held lock: $out" ;; esac
case "$out" in *after-lock*) bad "  ...and it went ahead (a HOLDER env from a non-ancestor was trusted)" ;; *) ok "  ...a HOLDER env naming a non-ancestor is not trusted" ;; esac

# 13. The stale-lock race (the lock library itself).
. "$SRC/scripts/lib/deploy-target-lock.sh"
L="$TMP/race-lock"
#  a) a pid that is alive but is NOT the process that took the lock (pid reuse)
#     is stale at once, not after the hour's wait.
mkdir -p "$L"; echo $$ > "$L/pid"; echo "Mon Jan  1 00:00:00 2001" > "$L/start"
if id=$(_dtl_live "$L"); then bad "a reused pid (start time differs) still counts as the holder"; else ok "a reused pid is a different process: the lock is stale"; fi
#  b) the steal is guarded: while another waiter holds the steal lock, nobody removes it.
mkdir -p "$L.steal"; _dtl_replace "$L" "$id"; rrc=$?
[ -d "$L" ] && ok "a waiter that loses the steal lock removes nothing" || bad "two waiters could both remove the stale lock"
[ "$rrc" = 1 ] && ok "  ...and reports it (1), so its caller sleeps instead of spinning" || bad "a lost steal returned $rrc (the caller would busy-loop)"
#     and a waiter held off by a steal lock polls, it does not spin.
mkdir -p "$TMP/spin/x_t" "$TMP/spin/x_t.steal"; echo 999999 > "$TMP/spin/x_t/pid"
: > "$TMP/spin.count"
OPENWOP_DEPLOY_LOCAL_POLL_S=1 OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S=2 bash -c '. "$1"; COUNT=$2
  _dtl_live() { echo look >> "$COUNT"; return 1; }   # count the looks
  deploy_target_lock "$3" w "x:t" >/dev/null' _ "$SRC/scripts/lib/deploy-target-lock.sh" "$TMP/spin.count" "$TMP/spin" &
spinp=$!; sleep 2.5; kill "$spinp" 2>/dev/null; wait "$spinp" 2>/dev/null
looks=$(wc -l < "$TMP/spin.count" 2>/dev/null | tr -d ' ')
[ "${looks:-0}" -ge 1 ] && [ "${looks:-0}" -le 6 ] && ok "a waiter blocked by a steal lock polls ($looks looks in 2.5 s), it does not busy-loop" || bad "busy-loop under a held steal lock: $looks looks in 2.5 s"
rmdir "$L.steal"
#  c) the identity is re-checked under the steal lock: a lock that a peer has
#     ALREADY replaced with its own (new identity) is never removed.
rm -rf "$L"; mkdir -p "$L"; echo $$ > "$L/pid"; _dtl_start $$ > "$L/start"
_dtl_replace "$L" "999999|Mon Jan  1 00:00:00 2001"
[ "$(cat "$L/pid" 2>/dev/null)" = "$$" ] && ok "a lock a peer already re-took is never removed by a waiter holding the old identity" \
  || bad "the waiter removed its peer's NEW lock"
#  d) the steal itself replaces a stale lock.
_dtl_replace "$L" "$$|$(_dtl_start $$)"
[ ! -d "$L" ] && [ ! -d "$L.steal" ] && ok "the stale lock is replaced, and the steal lock released" || bad "replace left '$(ls -d "$L"* 2>/dev/null)'"
#  e) two waiters on one dead lock: exactly one holds at a time.
mkdir -p "$TMP/racedir/x_t"; echo 999999 > "$TMP/racedir/x_t/pid"
for w in 1 2; do
  OPENWOP_DEPLOY_LOCAL_POLL_S=0.2 bash -c '. "$1"; deploy_target_lock "$2" "w$3" "x:t" >/dev/null || exit 1
    echo "in $3" >> "$4"; sleep 1; echo "out $3" >> "$4"; deploy_target_unlock' _ \
    "$SRC/scripts/lib/deploy-target-lock.sh" "$TMP/racedir" "$w" "$TMP/race.log" &
done
wait
seq=$(tr '\n' ' ' < "$TMP/race.log")
case "$seq" in "in "?" out "?" in "?" out "?" ") ok "two waiters on one dead lock never hold it at once ($seq)" ;; *) bad "overlapping holders: $seq" ;; esac
#  e) a steal lock whose taker died is cleared once it is 30 s old. This reads the
#     lock's mtime: on Linux a BSD-first `stat -f %m` succeeds with file-SYSTEM
#     output, so the age was never computed and the dead steal lock stayed forever.
D="$TMP/deadsteal"; mkdir -p "$D.steal"; old=$(( $(date +%s) - 120 ))
touch -d "@$old" "$D.steal" 2>/dev/null || touch -t "$(date -r "$old" +%Y%m%d%H%M.%S)" "$D.steal"
_dtl_replace "$D" "x|y" 2>/dev/null
[ -d "$D.steal" ] && bad "a 2-minute-old steal lock from a dead taker was not cleared" || ok "a steal lock older than 30 s from a dead taker is cleared"

# 14. deploy.sh APPENDS its bus id to OPENWOP_RELEASE_BUS_PARENT (review BLOCKER):
#     as deploy-queued's child it must not queue behind its parent's lease. Runs
#     the real release-bus.mjs acquire over test-release-bus.sh's fake gcloud.
FB="$TMP/fakebin"; mkdir -p "$FB" "$TMP/gcs"
sed -n "/^cat > \"\$BIN\/gcloud\" <<'FAKE'\$/,/^FAKE\$/p" "$SRC/scripts/test-release-bus.sh" | sed '1d;$d' > "$FB/gcloud"; chmod +x "$FB/gcloud"
printf '%s\n' '{"version":1,"slots":[],"active":[],"production":{}}' > "$TMP/gcs/queue.json"; echo 1000 > "$TMP/gcs/queue.json.gen"
RB() { PATH="$FB:$PATH" FAKE_GCS="$TMP/gcs" FAKE_GCLOUD_LOG="$TMP/gcs.calls" OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_HOST=hosta \
  OPENWOP_DEPLOY_QUEUE_POLL_S=1 node "$SRC/scripts/lib/release-bus.mjs" "$@" 2>&1; }
T=run:proj/us-central1/svc
p=$(RB acquire --id deployq-hosta-1 --kind deploy --targets "$T")
case "$p" in *"acquired deploy deployq-hosta-1"*) ok "the heartbeat's deploy-queued holds the target's lease" ;; *) bad "parent acquire: $p" ;; esac
line=$(grep -m1 '^    export OPENWOP_RELEASE_BUS_PARENT=' "$SRC/scripts/deploy.sh")
child_parent=$(DEPLOY_BUS_ID=deploy-hosta-2 OPENWOP_RELEASE_BUS_PARENT=deployq-hosta-1 bash -c "$line"'
echo "$OPENWOP_RELEASE_BUS_PARENT"')
c=$(OPENWOP_RELEASE_BUS_PARENT="$child_parent" RB acquire --id deploy-hosta-2 --kind deploy --targets "$T" --max-wait-min 0.04)
case "$c" in *"PROCEEDING anyway"*|*"waiting"*) bad "deploy.sh (parent '$child_parent') queued behind its own parent's lease: $(head -2 <<< "$c" | tr '\n' ' ')" ;;
  *"acquired deploy deploy-hosta-2"*) ok "deploy.sh under deploy-queued goes at once (parent ids '$child_parent')" ;;
  *) bad "child acquire: $c" ;; esac
manual=$(DEPLOY_BUS_ID=deploy-hosta-3 bash -c "unset OPENWOP_RELEASE_BUS_PARENT; $line"'
echo "$OPENWOP_RELEASE_BUS_PARENT"')
[ "$manual" = deploy-hosta-3 ] && ok "a hand deploy's parent list is just its own id" || bad "hand deploy parent: '$manual'"

echo "  $pass passed, $fail failed"
[ "$fail" -eq 0 ]
