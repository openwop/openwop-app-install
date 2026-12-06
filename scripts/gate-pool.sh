#!/usr/bin/env bash
# ADR 1233 — the gate-machine pool's front door. OFF unless OPENWOP_GATE_POOL=on.
#
#   scripts/gate-pool.sh enqueue --prs 6598,6592   queue a train for any ready Mac
#   scripts/gate-pool.sh status                    jobs, leases, results, live machines
#   scripts/gate-pool.sh preflight                 is THIS Mac ready to gate for the pool?
#   scripts/gate-pool.sh worker                    claim ONE job, gate it, land it (or not)
#   scripts/gate-pool.sh loop [--every 60]         a worker after another (the launchd job
#                                                  the ADR's rollout installs; never by default)
# Switches (all default OFF): OPENWOP_GATE_POOL, OPENWOP_GATE_POOL_SPECULATE,
# OPENWOP_GATE_POOL_PARALLEL_BISECT, OPENWOP_VITEST_SHARDS (>= 2). See the ADR.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  loop)
    shift; every=60
    [ "${1:-}" = --every ] && { every="${2:-60}"; shift 2; }
    [ "${OPENWOP_GATE_POOL:-off}" = on ] || { echo "gate-pool: off (OPENWOP_GATE_POOL=on enables it)"; exit 0; }
    while :; do node "$HERE/lib/gate-pool.mjs" worker "$@"; sleep "$every"; done ;;
  *) exec node "$HERE/lib/gate-pool.mjs" "$@" ;;
esac
