# ADR 1359 — The release bus as a layer over tracegate-ci's bus (bus convergence, step C)

Status: Proposed (2026-12-23). Nothing here is implemented; each phase below needs its own go-ahead.

## Context

Two programs now keep a cross-machine release bus in the same bucket:

- **openwop-app** (ADR 0991): `scripts/lib/release-bus.mjs` writes `queue.json` (`active[]` leases,
  `production`, `coordinator`) and create-only `events/*.json` at the bucket root, plus failure packets
  (0991 P4) and `presence/<host>.json` with the per-machine `listen` / per-session `wait` (0991 D10).
- **tracegate-ci** (`tracegate bus`): writes `state.json` leases and its own events under its own prefix,
  and is what every non-openwop project on these machines uses.

tracegate-ci's design note `docs/design/bus-convergence.md` proposed three steps. On 2026-12-19 the user
took **step A only** (tracegate reads `queue.json`; the two records are read together, never written
together) and declined step B (tracegate writing into `queue.json`). This ADR is **step C**: openwop-app
adopting tracegate's bus as the engine under `release-bus.mjs`, keeping its CLI.

What prompted it: the dashboard (Tracegate UI, with hyvefloor's private plugin) now has to read both
records and merge them, and a tracegate train on one machine cannot see an openwop deploy on another
unless step A lands. One engine would remove the merge and the blind spot.

## Decision (proposed)

**D1 — `release-bus.mjs` keeps its CLI and its guarantees.** Every caller (`release-bus.sh`, the train,
`deploy.sh`, the release-manager skill, `bus-report-issue.sh`) keeps calling it unchanged. ADR 0991's
D2 (no lock), D3 (leases go STALE), D4 (never block, always exit 0, one 10 s deadline) and D6 (read only
to warn) stay in force and are tested at the CLI, whatever engine is underneath.

**D2 — The generic verbs move to tracegate; openwop's own stay.**

| `release-bus.mjs` verb | After step C |
|---|---|
| `claim`, `release`, `renew`, `status`, `warn-others`, `note`, `notes` | delegated to `tracegate bus …` |
| `acquire` (0991 D9, the bounded per-target deploy wait) | stays in openwop-app, reading leases through tracegate |
| `set-production`, `publish`, `scan` | stay in openwop-app, on the same bucket |
| `failure-put`, `failure-fetch`, `failure-show`, `failures` (0991 P4) | stay in openwop-app |
| `listen`, `wait`, `who` (0991 D10, presence) | stay in openwop-app, mirroring tracegate's events instead of its own |

**D3 — One record, tracegate's.** Leases live in tracegate's `state.json` and events in its prefix.
`queue.json` keeps only what tracegate has no notion of (`production`, `coordinator`) until a later ADR
decides whether those belong in tracegate too. This reverses nothing from 2026-12-19: tracegate still
never writes into `queue.json`; openwop-app moves its leases out of it instead.

**D4 — Behind a switch, with a shadow run first.** `OPENWOP_RELEASE_BUS_ENGINE=tracegate|native`
(default `native` until P3). Removing the switch is its own decision.

## What tracegate-ci needs first (prerequisites, in tracegate-ci)

1. `tracegate bus renew <id> [--lease-min m]` (openwop renews long gates; tracegate has no renew).
2. `targets[]` on a lease, passed by the caller (0991 D9 queues deploys per target; the 2026-12-19
   decision already says tracegate takes targets from the caller, never from deploy config).
3. A never-fail mode matching 0991 D4: one overall deadline, exit 0, `unavailable (<reason>)` on any error.
4. Note fields `from` / `to` / `re` and the credential scan, with the same refusal rules as 0991 D8.
5. An event stream `listen` can tail cheaply (a `--since` cursor on `bus status --json`).

## Alternatives weighed

- **Keep two buses (status quo).** Costs nothing now. The dashboard already merges them through a
  plugin; the blind spot is only tracegate trains not seeing openwop deploys, which step A alone fixes.
  *This is the main competitor, and may be the right answer: see the open questions.*
- **Step B (tracegate writes `queue.json`).** Declined on 2026-12-19: tracegate would write into the
  record openwop's trains and deploys depend on.
- **Move everything, extensions included, into tracegate.** Would put openwop's production record,
  failure packets and D10 push delivery into a public tool that promises to work anywhere with no
  dependencies. Out of proportion.

## Trade-offs

- Gains: one lease record for every project on every machine; one reader for the dashboard; tracegate's
  tests and releases cover the shared part.
- Costs: openwop-app's release path depends on tracegate-ci's bus (it already depends on tracegate-ci for
  gates); a migration of the busiest coordination code in the repo; five prerequisites in another repo.
- Risk: a bus regression stops warnings, not merges (0991 D4/D6 keep the bus advisory), so the blast
  radius is visibility, not shipping.

## Phased plan

| Phase | What | Gate |
|---|---|---|
| P0 | tracegate-ci prerequisites 1–5, released | tracegate-ci's own tests |
| P1 | Step A from openwop's side: `status` / `warn-others` also show tracegate leases (read-only) | `release-bus` tests; no writes change |
| P2 | Shadow: with the switch on, writes go to both engines and `status` diffs them; log mismatches | a week of zero unexplained diffs |
| P3 | Default `tracegate`; `native` stays as the fallback | user decision |
| P4 | The dashboard plugin stops reading the bucket root; `queue.json` slims to D3 | user decision |

Every phase lands as a PR through the release train like any other change, never merged by hand.

## Open questions

- [ ] **Is step C worth it, or is step A enough?** Step A (P1) removes the only operational blind spot.
  Recommendation: do P0 and P1, then decide on P2+ with a week of P1 in use.
- [ ] Do `production` and `coordinator` move into tracegate later, or stay openwop-only for good?
- [ ] Does `listen` (D10) mirror tracegate's events directly, or does tracegate grow its own push
  delivery that `listen` then wraps?
- [ ] Who owns the switch flip in P3: the release manager, or the user?
