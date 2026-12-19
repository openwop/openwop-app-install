# ADR 1248 — Preflight: a foreign gate queued in the heavy slot is not a competitor

Status: implemented

Date: 2026-12-15

Builds on: ADR 1166 D2 (the machine-wide heavy slot), ADR 1232 (its scheduler),
the 2026-09-29 `--wait-foreign` change to `scripts/preflight-suite.sh`
(commit `2c52dc9af6`, no ADR of its own), and the 2026-10-26 machine-wide
ci-claims markers (`scripts/lib/ci-claims.sh`).

## Context

`npm run ci` enters `scripts/preflight-suite.sh --ci-exec`, which waits (up to
`OPENWOP_CI_WAIT_MAX_MIN`, default 90) while a suite from another checkout of
this repo runs, and, with `--wait-foreign` (on by default), while a suite from
OUTSIDE this repo runs. A foreign merge train counts from its claim through its
gate, through its ci-claims marker.

What happened on MacBook-Pro-48, 2026-12-14/15, and where each part comes from:

- **In a log.** `rm-d9-train-fa7-20261214T2212.log` lists
  `pid 8312 /Users/david/dev/casavoga-train [train gating #1268 1273]` 45 times,
  beside 44 `waiting 60s` lines that run from 0 s to 2580 s of the 5400 s cap.
  The repo was otherwise clear. The log does not show that wait reaching the cap.
- **Seen live, not in a log.** The release manager read that CasaVoga process tree
  while it was stuck: `merge-train.sh → npm exec hyvemind gate → bash
  casavoga/scripts/ci.sh → bash …/casavoga-train/scripts/heavy.sh --class pre-pr
  casavoga-train:casavoga-first -- …`, WAITING in `~/.openwop-heavy-queue` behind
  the openwop-app train. The release manager also reported green gates going from
  a median of ~25 minutes to 2–3 hours.

> **CORRECTED 2026-12-16.** The first draft cited
> `rm-d9-train-6797-20261215T0140.log`. `prune-logs` has since cut that file to its
> last 4 MB, and what is left has no such line, so it is not evidence. The fa7 log
> is cut the same way, so its counts are a floor.

Neither side can move in this state until the cap expires.

A tree that is only waiting for the heavy slot runs nothing, so it cannot
contend with anything. Waiting on it is a deadlock that is broken only by the cap.

## Decision

A foreign entry (one foreign suite PROCESS, or a foreign train's marker) is dropped from
the `--wait-foreign` wait when heavy.sh's own files show that its whole process
tree is only queued:

1. the slot has a holder (`<slot>/owner`, `pid=`) whose pid is live, and the
   queue directory can be read;
2. neither that holder nor the beside job (`<state>/beside/owner`) is the entry,
   in its tree, or above it. A tree running inside the slot competes;
3. the tree contains at least one heavy.sh process with a queue ticket
   (`<queue>/<epoch>-<pid>`, as heavy.sh writes it), every other heavy.sh in it
   only wraps such a waiter, and no process in it is a test runner
   (`FOREIGN_ARGV`: `vitest run`, the Playwright runner).

Any other state is uncertain, and uncertain means wait, as before. That covers
a missing or unreadable owner file, no holder, an unreadable queue, a ticketless
heavy.sh, a live process `ps` cannot read, and a runner anywhere in the tree.

The verdict is per process, taken inside `find_foreign` before it groups by
worktree.

> **CORRECTED 2026-12-16 (review of #6824).** The first version took it once per
> worktree, on the first pid listed. A waiting heavy.sh is itself listed, because
> its arguments name the vitest it will run, so a running suite in the same
> worktree was dropped with it and the gate started beside it. It also read an
> empty `ps` answer as "exited" without checking that the process was gone.

The dropped entry is still printed, on its own line:

```
  queued    : pid 8312    up 15:47:08  /Users/david/dev/casavoga-train  [train gating #1268 1273]
              queued in the heavy slot behind <owner> (pid N, an ancestor of this gate) — not a competitor
```

Unchanged: `OPENWOP_CI_WAIT_FOREIGN=0` (no foreign wait at all), the 90-minute
cap and its banner, same-repo competitor detection, the claim, and `--check`.

The paths are heavy.sh's defaults (`~/.openwop-heavy-slot`, `~/.openwop-heavy-queue`,
`~/.openwop-heavy-state`) or its `OPENWOP_HEAVY_*_DIR` overrides.
`.git/probes/heavy.sh` execs `scripts/heavy.sh` and keeps the pid, and
CasaVoga's `scripts/heavy.sh` is byte-identical (ADR 1232 D6), so all three share
one slot and one queue.

> **CORRECTED 2026-12-16 (review follow-up to #6824).** `report_once` joined the
> detector's lines and the ci-claims markers into one list, and read five
> tab-separated fields as "already judged queued". A marker with a tab in its path
> or label has five, so it was dropped from the wait unchecked. The two lists are
> now separate, and every marker is judged.

## Alternatives weighed

- **Parse `heavy.sh --status`.** That is the same data as text meant for people.
  Reading the owner file and the tickets is what heavy.sh itself does
  (`owner_pid`, ticket names), and it has no formatting to drift.
- **Exempt foreign gates while THIS gate holds the slot.** That is narrower than
  the measured case needs, and wrong in the other direction: a foreign tree
  running a suite outside the slot competes whoever holds it.
- **Drop `--wait-foreign` for trains.** That would bring back the 2026-09-29
  myndhyve-sec case, a foreign fleet reddening a gate on timeouts.
- **Shorten the cap.** That treats the symptom. A real foreign suite still
  deserves the full wait.

## Trade-offs

- A queued tree can acquire the slot right after a poll calls it queued. Then
  our gate's own heavy.sh steps queue behind it, and heavy.sh serialises them.
  That is the slot's job and not a contention this check must catch.
- A tree that runs non-test heavy work (an `npm ci`) outside the slot while also
  queued elsewhere is classed as queued. The rule's scope is test runners, as
  `find_foreign`'s always was.

## Implementation

| Part | Where |
|---|---|
| `foreign_queued`, `proc_tree`, `heavy_ticket`; the `queued` line in `report_once` | `scripts/preflight-suite.sh` |
| Arm 17 (a) queued → not waited on, own line; (b) holds the slot → waited on; (c) suite with no heavy.sh → waited on; (d) unreadable owner / missing queue / no holder → waited on; (e) queued and running suites in one worktree → waited on; (f) `ps` cannot read a live process → waited on; (g) a tab in a marker's label or path → still waited on | `scripts/test-preflight-suite.sh` |
| Sabotage witnesses | PR #6824 |
| CLAUDE.md correction note | `CLAUDE.md` § "Working in parallel sessions" |
