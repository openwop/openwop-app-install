# vitest-shard-hook.sh — ci.sh's hook into the sharded backend lane (ADR 1233 D4).
# Sourced by scripts/ci.sh. OFF unless OPENWOP_VITEST_SHARDS >= 2 AND
# OPENWOP_GATE_POOL=on; off, vitest_shard_lane returns 10 at once and ci.sh runs
# the lane exactly as before.
#
#   vitest_shard_lane <lane dir> [VAR=value…]
#     10   not engaged: run the lane as before (also: Tracegate is SELECTING files,
#          i.e. enforce — a subset is cheaper than sharding the whole lane)
#     0    every shard ran on one tree and toolchain, every file exactly once, merged green
#     else red, incomplete (3) or not comparable (4): the lane FAILS — never green
_VITEST_SHARD_MJS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/vitest-shard.mjs"

vitest_shard_lane() {
  local dir="$1"; shift
  case "${OPENWOP_VITEST_SHARDS:-0}" in ''|*[!0-9]*) return 10 ;; esac
  [ "${OPENWOP_VITEST_SHARDS:-0}" -ge 2 ] || return 10
  [ "${OPENWOP_GATE_POOL:-off}" = on ] || return 10
  [ "${TG_MODE:-}" != enforce ] || { echo "vitest-shard: Tracegate is selecting files (enforce) — not sharding"; return 10; }
  [ -f "$_VITEST_SHARD_MJS" ] || return 10
  ( cd "$ROOT/$dir" && env "$@" OPENWOP_TRACEGATE_RECORD="${TG_RUN:-}" node "$_VITEST_SHARD_MJS" lane --total "$OPENWOP_VITEST_SHARDS" )
}
