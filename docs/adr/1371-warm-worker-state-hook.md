# ADR 1371 — A state hook for warm test workers: not now, the train's backend lane stays cold

Status: Accepted (the hook is not adopted for now; see "What would change the answer")

Date: 2026-12-23

Prototype: [`proto/warm-state-hook`](https://github.com/openwop/openwop-app/tree/proto/warm-state-hook),
measured at [`a07d82d066`](https://github.com/openwop/openwop-app/commit/a07d82d066c6255a919a7830a5615164c8087964). It is not on main.

Builds on: ADR 1237 P2 (warm pool), ADR 0880 (Tracegate)

## Context

A warm vitest worker runs many files in one process, so module state one file leaves
reaches the next. ADR 1237 P2 resets known state by hand (`test/setup/warmReset.ts`).
Each new leak so far was found by a red run and needed its own reset. A count of `src/`
found about 900 module-level mutable variables in modules those resets do not touch.

The prototype replaces the hand resets for module state. A vite transform records every
top-level variable of each `src/` module and test helper, and the state goes back to its
worker-start value before each file. Two modes: `merge` adds modules that load later to
the saved state, and `eager` loads them all at worker start.

## Measurements

One job on 2026-12-23, one worker, prototype at `a07d82d066`, on a machine other jobs were
also using.

| | Hand resets | Hook, `merge` | Hook, `eager` |
|---|---|---|---|
| Leak pairs fixed, of the 7 that reproduced with neither | not run | 7 | 7 |
| 40-file list, unrecorded, two runs | 26 s, 27 s | 30 s, 42 s | 39 s, 55 s |
| Worker memory at the end of those runs | 1008, 638 MB | 1033, 955 MB | 910, 1693 MB |
| Footprints identical to a hand-reset run, of 36 | 36 (repeat run) | 22 | 0 |
| Restore before each file, median | not measured | 16 ms | 17 ms |

- An eighth pair (`monetization-g5-canvas-routes`, then `monetization-g4-share-mint`)
  passed with no resets here, so it says nothing about the hook.
- `merge` lost five functions from footprints and gained three modules. `eager` gained 72
  modules, most of them in all 36 files.
- One late module writes into another: `demoCrmSeed.ts` registers its stores in
  `hostExtPersistence.ts`.
- Time and memory are too noisy to rank the modes. No full warm run was made.
- The prototype fails typecheck (`findLastIndex` in `warmState.ts` needs a newer `lib`).

## Decision

Do not adopt the hook. Trains keep running the backend lane cold.

1. Tracegate chooses tests by footprint. A function missing from a footprint can let a
   changed file reuse an old green verdict. A module added to every footprint makes tests
   run that did not need to.
2. The list showed no time saved against the hand resets, and a full run is unmeasured.
3. Cold needs none of this: a fresh process has no earlier file's state.

The cost is that the backend lane does not get the warm pool's speed-up. The hand resets
stay for warm runs outside trains.

## What would change the answer

All of these, measured:

- Footprints under the hook match a cold run's for every file, or each difference is
  explained and shown not to change what Tracegate selects.
- A full warm backend run with the hook fails nothing that passes cold, in more than one
  file order.
- That run is faster than the cold lane by enough to pay for a transform over every
  module, on a quiet machine, with worker memory inside the pool's limit.

## Alternatives

- **Keep adding hand resets and run trains warm.** Rejected: a new leak shows up as a red
  train, and train 11 had four such failures.
- **Send each victim file cold.** Useful for a single file whose cause is not found. It
  leaves the leak in place for the next file.
