# gate-pool-hook.sh — merge-train's hook into the gate-machine pool (ADR 1233).
# Sourced by scripts/merge-train.sh. Outside the pool (no OPENWOP_GATE_POOL_JOB,
# which only the pool's worker sets) every function is a no-op that returns 0.
#
#   gate_pool_land_guard <gated tree>   before the first merge: take the pool's ONE
#                                       right to land this job. FAILS CLOSED — a lost
#                                       lease, a token another machine holds, or an
#                                       unreachable bucket all return 1, and
#                                       merge-train then merges nothing.
_GATE_POOL_MJS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/gate-pool.mjs"

gate_pool_land_guard() {
  [ -n "${OPENWOP_GATE_POOL_JOB:-}" ] || return 0
  if [ -z "${OPENWOP_GATE_POOL_EPOCH:-}" ] || [ ! -f "$_GATE_POOL_MJS" ]; then
    echo "merge-train: pool job ${OPENWOP_GATE_POOL_JOB} has no epoch or no gate-pool.mjs — not landing (ADR 1233)" >&2
    return 1
  fi
  # Exit 0 is not enough: the grant must SAY so. A script that silently did nothing
  # (it happened: an entry-point check that never matched) must not read as a grant.
  local out rc=0
  out="$(node "$_GATE_POOL_MJS" land-token --job "$OPENWOP_GATE_POOL_JOB" --epoch "$OPENWOP_GATE_POOL_EPOCH" --tree "${1:-}" 2>&1)" || rc=$?
  printf '%s\n' "$out" >&2
  [ "$rc" -eq 0 ] && grep -q "^gate-pool: land token for ${OPENWOP_GATE_POOL_JOB} is ours" <<< "$out" && return 0
  echo "merge-train: the pool did not grant the land token for ${OPENWOP_GATE_POOL_JOB} — not landing (ADR 1233)" >&2
  return 1
}
