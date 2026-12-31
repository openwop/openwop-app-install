# deploy-target-lock.sh — ADR 1232 D1: one deploy per target on THIS machine.
#
# Source it. Every deploy path takes it: deploy-queued.sh (the heartbeat) and
# deploy.sh itself (a deploy by hand), so no two local deploys to one server
# overlap even when the release bus is unreachable (the bus is fail-open). A
# child deploy.sh started by deploy-queued.sh INHERITS its parent's locks: the
# holder exports OPENWOP_DEPLOY_TARGET_LOCK_HOLDER=<pid>, and a lock held by
# that pid, when that pid is one of our ancestors, counts as ours.
#
#   deploy_target_lock <dir> <name> <targets,comma,joined>   0 held, 75 gave up
#   deploy_target_unlock                                     release what WE took
#
# A lock is a directory holding `pid` and `start` (the holder's process start
# time, so a reused pid is seen as a different process and does not block),
# plus `owner`. A dead or reused holder is replaced under a steal lock (`mv`,
# then re-check), so two waiters can never both replace it and delete each
# other's new lock. Waits up to OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S (default 3600;
# 0 = forever), polling every OPENWOP_DEPLOY_LOCAL_POLL_S (default 10).

_DTL_HELD=""

_dtl_start() { ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //;s/ $//'; }
# GNU stat first: on Linux `stat -f` is a file-SYSTEM query that succeeds with the wrong value.
_dtl_mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || date +%s; }
_dtl_ancestor() { # is <pid> this shell or one of its ancestors?
  local want=$1 p=$$ i=0
  while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null && [ "$i" -lt 64 ]; do
    [ "$p" = "$want" ] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' '); i=$((i + 1))
  done
  return 1
}
# Prints the lock's identity ("pid|start") and returns 0 while its holder is the
# same live process that took it.
_dtl_live() {
  local l=$1 pid start now_start
  pid=$(cat "$l/pid" 2>/dev/null); start=$(cat "$l/start" 2>/dev/null)
  echo "$pid|$start"
  [ -n "$pid" ] || { [ $(( $(date +%s) - $(_dtl_mtime "$l") )) -lt 60 ]; return; }   # being created
  kill -0 "$pid" 2>/dev/null || return 1
  now_start=$(_dtl_start "$pid")
  [ -z "$start" ] || [ "$start" = "$now_start" ]
}
# Returns 1 while another waiter holds the steal lock (the caller sleeps a poll
# before looking again, as heavy.sh's replace_slot does), so it never busy-loops.
_dtl_replace() { # replace <lock> <identity judged stale>
  local l=$1 id=$2 gone
  if ! mkdir "$l.steal" 2>/dev/null; then
    # A steal lock whose taker died mid-steal is cleared after 30 s.
    [ $(( $(date +%s) - $(_dtl_mtime "$l.steal") )) -ge 30 ] && rm -rf "$l.steal"
    return 1
  fi
  if [ "$(cat "$l/pid" 2>/dev/null)|$(cat "$l/start" 2>/dev/null)" = "$id" ]; then
    gone="$l.gone.$$"
    mv "$l" "$gone" 2>/dev/null && rm -rf "$gone"
  fi
  rmdir "$l.steal" 2>/dev/null
  return 0
}

deploy_target_lock() {
  local dir=$1 name=$2 targets=$3 keys key l id t0 said="" max poll
  max="${OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S:-3600}"; poll="${OPENWOP_DEPLOY_LOCAL_POLL_S:-10}"
  mkdir -p "$dir" || return 0
  keys=$(printf '%s\n' ${targets//,/ } | sed '/^$/d' | sort -u)
  [ -n "$keys" ] || keys="repo:$name"
  t0=$(date +%s)
  for key in $keys; do
    l="$dir/$(printf '%s' "$key" | tr -c 'A-Za-z0-9._-' '_')"
    while :; do
      if mkdir "$l" 2>/dev/null; then
        _dtl_start $$ > "$l/start"; echo $$ > "$l/pid"
        printf '%s %s\n' "$name" "$(date -u +%FT%TZ)" > "$l/owner"
        _DTL_HELD="$_DTL_HELD $l"; break
      fi
      # Inherited: our deploy-queued parent holds it for us.
      if [ -n "${OPENWOP_DEPLOY_TARGET_LOCK_HOLDER:-}" ] && [ "$(cat "$l/pid" 2>/dev/null)" = "$OPENWOP_DEPLOY_TARGET_LOCK_HOLDER" ] \
         && _dtl_ancestor "$OPENWOP_DEPLOY_TARGET_LOCK_HOLDER"; then
        echo "deploy lock: $key is held by our parent (pid $OPENWOP_DEPLOY_TARGET_LOCK_HOLDER); inheriting it"
        break
      fi
      if ! id=$(_dtl_live "$l"); then _dtl_replace "$l" "$id" || sleep "$poll"; continue; fi
      [ -n "$said" ] || { echo "waiting for this machine's deploy to $key ($(cat "$l/owner" 2>/dev/null), pid $(cat "$l/pid" 2>/dev/null))"; said=1; }
      if [ "$max" != 0 ] && [ $(( $(date +%s) - t0 )) -ge "$max" ]; then
        deploy_target_unlock; return 75
      fi
      sleep "$poll"
    done
  done
  # Children inherit what we took (an all-inherited set keeps the parent's id).
  [ -n "$_DTL_HELD" ] && export OPENWOP_DEPLOY_TARGET_LOCK_HOLDER=$$
  return 0
}

deploy_target_unlock() {
  local l
  for l in $_DTL_HELD; do
    [ "$(cat "$l/pid" 2>/dev/null)" = "$$" ] && rm -rf "$l"
  done
  _DTL_HELD=""
  return 0
}
