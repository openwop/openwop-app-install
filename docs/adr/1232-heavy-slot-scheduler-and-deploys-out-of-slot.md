# ADR 1232 — Heavy-slot scheduler, and deploys out of the slot

Status: Accepted

Date: 2026-12-03

Builds on: ADR 1166 D2 (the machine-wide heavy slot), ADR 0991 D9 (per-target
release-bus deploy queue). Implements plan items 1 and 8, and the slot half of
item 6, of the CI deep-dive report *Unblock the merge queue, not the tests*
(`openwop-ci-research/reports/Local CI gating best practices.md`, 2026-12-03).

## Context

`scripts/heavy.sh` is one machine-wide FIFO mutex with a light-job fast path and
a four-hour give-up. Every train gate, main-health check, deploy, pre-PR check
and agent test run of six repos takes it in turn. The report measured, over
seven days on MacBook-Pro-48:

- the slot was effectively 100% held; acquire waits had a **55-minute median
  for main-health checks (2 h 08 m max)**, **3 h 14 m and 3 h 33 m for two
  trains**, and **28–40 minutes for deploys**. Two jobs hit the four-hour
  give-up and never ran;
- the openwop-app deploy queued at 05:25Z, **gave up after four hours** ("not a
  deploy failure") and ran only after another 33-minute wait;
- light agent checks jumped the queue, so trains and main-health checks starved;
- kicktodo's stale vendored `test-heavy.sh` (203 diff lines behind, missing the
  11-29 memory-pressure pin) read the host's real memory state and **hung
  1 h 50 m inside the real slot**: no bounded hold, no lease, and a self-test
  touching the production lock namespace;
- the slot keeps **no acquire/release journal**, so utilisation could only be
  inferred from logs.

Industry practice keeps routing, ordering and mutual exclusion apart. Buildkite
orders jobs by an integer priority (higher first, equal FIFO) and scopes mutual
exclusion to named concurrency groups such as `payment-gateway/deploy`
([job priority](https://buildkite.com/docs/pipelines/configure/workflows/job-priority.md),
[concurrency](https://buildkite.com/docs/pipelines/controlling-concurrency)); a
deploy is fast because it never shares a mutex with tests. DORA asks for deploys
"at any time, on demand" ([DORA](https://dora.dev/capabilities/continuous-delivery/)).
Kleppmann's rule for locks is a lease with expiry, renewed by the worker, plus a
fencing token so a paused stale holder cannot act
([Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)).
On macOS, `taskpolicy -b` confines a process tree to efficiency cores and
throttles its I/O ([taskpolicy(8)](https://unix.com/man-page/mojave/8/taskpolicy/));
and resource-affected flaky tests are 46.5% of flakes, with CPU starvation the
main factor in JavaScript ([Silva et al., arXiv 2310.12132](https://arxiv.org/pdf/2310.12132)),
so extra load beside a gate is not free.

## Decision

### D1 — Deploys leave the heavy slot

`scripts/deploy-queued.sh` (the heartbeat's deploy path) no longer calls
`heavy.sh`. A deploy waits only for another deploy to the **same target**:

1. a **local per-target lock** (`night-reports/deploy-target-locks/<target>`,
   `scripts/lib/deploy-target-lock.sh`), so two deploys from this machine never
   overlap even when the bus is unreachable. Bounded by
   `OPENWOP_DEPLOY_LOCAL_MAX_WAIT_S` (default 3600); a give-up exits 75, is
   reported as "not a deploy failure", and the next heartbeat re-queues it;
2. the **ADR 0991 D9 per-target release-bus lease** (`release_bus_acquire_hold
   --targets …`, bounded and fail-open, unchanged semantics). `deploy.sh` is
   started with `OPENWOP_RELEASE_BUS_PARENT=<our id>`, so its own acquire does not
   queue behind its parent.

> **CORRECTED 2026-12-03 (review lane, packet `6609-5ab76e99832e`).** Three
> holes in the first cut of D1:
>
> - **BLOCKER: `deploy.sh` REPLACED `OPENWOP_RELEASE_BUS_PARENT` with its own
>   id**, dropping the `deployq-…` id it inherited, so every queued deploy would
>   have waited the full 60-minute bus bound behind its own parent's lease. It
>   now APPENDS (`<own id>,<inherited ids>`). Witnessed by
>   `test-deploy-queued.sh` arm 14, which runs the real `release-bus.mjs
>   acquire` over the fake gcloud from `test-release-bus.sh` with the line
>   lifted from `deploy.sh` (red while the line replaces).
> - **The stale-lock replace raced:** two waiters could both judge a dead lock
>   stale, and the second `rm -rf` deleted the first's NEW lock. Replacement now
>   runs under a steal lock (`<lock>.steal`, `mkdir`), re-checks the identity it
>   judged stale, and moves the lock aside (`mv`) before deleting it, as
>   `heavy.sh`'s `replace_slot` does. A lock records its holder's process start
>   time (`ps -o lstart=`), so a **reused pid** is a different process and the
>   lock is stale at once instead of blocking for the hour.
> - **`deploy.sh` itself takes the lock**, so a hand deploy and a heartbeat
>   deploy exclude each other on this machine even with the bus down. A
>   `deploy.sh` started by `deploy-queued.sh` inherits its parent's lock: the
>   holder exports `OPENWOP_DEPLOY_TARGET_LOCK_HOLDER=<pid>`, honoured only when
>   that pid holds the lock AND is an ancestor (an env var alone, copied into an
>   unrelated shell, is not trusted). Off switch for the hand path:
>   `OPENWOP_DEPLOY_LOCAL_LOCK=off`.

**What ships is decided after the wait**, exactly as before: fetch, read the tip,
re-read the live commit, ship nothing if the tip is already live, re-run the
smash-deploy gate and the smash-hold marker, then check out, reinstall a moved
lockfile, and run `deploy.sh`. `deploy.sh`'s own preflight (tip of `origin/main`,
clean tree, live commit an ancestor) is unchanged, so **only gated `main`
commits ship and production never moves backwards**.

The one local CPU-heavy part of a deploy is the frontend build (the backend image
builds remotely). It and the deploy worktree's `npm ci` now run at reduced
priority: `OPENWOP_DEPLOY_BUILD_PRIORITY` = `nice` (default, `nice -n 10`),
`background` (`taskpolicy -b`), or `normal`. That is a three-line change to
`deploy.sh` (outside this ADR's file set, kept minimal). `heavy.sh` itself runs
any `deploy`-class command at once, outside the slot.

**Off switch:** `OPENWOP_DEPLOY_VIA_HEAVY_SLOT=1` restores the slot path (as a
train-class step); `OPENWOP_DEPLOY_BUILD_PRIORITY=normal` restores full priority.

### D2 — Priority classes replace the single FIFO

When the slot frees, the next waiter is chosen by:

1. **age**: a waiter older than `OPENWOP_HEAVY_STARVE_MIN` (default 60) goes
   before every younger one; among those, class then first-come-first-served —
   so no class starves;
2. **class**: `train` > `pre-pr` > `agent` > `health` (`deploy` is above all of
   them and never takes the slot, D1);
3. **`--light` first, within its own class only** — a light agent run can no
   longer jump a waiting train;
4. FIFO.

> **CORRECTED 2026-12-09 (ADR 1237, user decision): a `prove` class now sits
> between `pre-pr` and `agent`** — `train` > `pre-pr` > `prove` > `agent` >
> `health`. It is the Tracegate daemon's speculative prover (ADR 1237 P4), which
> queues its proofs through `heavy.sh --class prove` (owners named `*:prove` map
> to it). It ranks ahead of agent jobs so a READY head is proven before ad-hoc
> agent work, and below `pre-pr` so it never delays a PR's own checks. While it
> holds the slot the daemon gives the slot back after its current batch when a
> `train` or `pre-pr` waiter queues (`yield_mid_run` / `higher_class_waiting` in
> `scripts/tracegate-daemon.sh`), and a live gate still skips the tick. No class
> pre-empts a running holder; the prover's yield is voluntary.

> **CORRECTED 2026-12-07 — "among those, class then first-come-first-served"
> starved exactly the waiters aging exists for.** Aging only worked while the
> trains were young. Once trains also waited past 60 min, every waiter was aged,
> class order applied again among them, and trains always won. MEASURED on
> MacBook-Pro-48: a myndhyve `ci:quick` (pre-pr) waited from 13:14Z to past
> 16:26Z; two agent jobs of a few minutes each (a backend `npm ci` and a
> `ci:quick`) hit the 2 h agent max wait and gave up with exit 75 (`gave-up` in
> `history.tsv`); meanwhile 45–120-minute trains were granted one after another.
>
> **Decision:** among aged waiters, the longest-waiting goes first (FIFO by
> enqueue time); class only breaks a tie at the same second. Class, then
> `--light`, then FIFO still order the waiters below the bound, so a young train
> still beats a young agent. A short job does **not** get to beat an equally
> aged train: heavy.sh cannot know a job is short (`--light` is self-declared,
> and on 2026-12-03 light jobs that jumped the queue starved trains), and pure
> FIFO among the aged bounds every aged waiter's wait by the holds of the older
> aged waiters ahead of it, which is the guarantee aging exists to give.
>
> **The max wait is held for an aged `pre-pr` or `agent` waiter** while it waits
> only for this slot's holder or an older aged waiter: that work is bounded by
> its own max hold, and giving up there throws away the turn aging earned. A
> waiter still gives up at its bound before it ages, and while it waits on
> memory pressure or another repo's slot, or while an older copy is queued
> (there the aged are still ranked by class, so its bound is what stops it).
> `train` and `health` keep their 4 h bound unchanged.
>
> > **CORRECTED 2026-12-07 (review lane, same PR) — "that work is bounded by its
> > own max hold" is false, so the hold has a ceiling.** A ticket ahead is pruned
> > only when its pid is gone. A waiter stopped with SIGSTOP or Ctrl-Z, or a
> > SIGKILLed one whose pid was reused, keeps a live pid and never takes the slot,
> > so under aged FIFO it is next forever. A lease-less holder (an older copy,
> > judged by pid alone) or a `--max-hold 0` holder never expires. Reproduced: a
> > free slot, an older live `class=agent` ticket, `MAX_WAIT_AGENT=3` → `main`
> > gives up at 3 s, the first head of this PR waited indefinitely. **Decision:**
> > the held wait ends at `OPENWOP_HEAVY_AGED_WAIT_X` (default 3) times the class
> > max wait (6 h for an agent, 12 h for pre-pr), then the waiter gives up as
> > before (exit 75), saying it reached the ceiling. The alternative, holding on
> > `turn` only while the ticket ahead shows progress (each waiter refreshing its
> > ticket mtime every poll), was rejected: old copies do not refresh their
> > tickets, so every old waiter would read as stuck during the rollout, and it
> > does not cover the lease-less holder. A ceiling needs nothing from any other
> > copy. Witnessed by arms 19f (stuck live ticket) and 19g (lease-less holder),
> > both red with the ceiling removed.
>
> **Mixed versions:** a ticket from a copy that knows this rule carries
> ` aged=fifo`. While any `class=` ticket lacks it, every copy ranks the aged by
> class as before, for the same reason as the D2 deferral below: an old copy
> holding an aged train and a new copy holding an older aged agent would each
> wait for the other with the slot free. Every repo that vendors heavy.sh must
> re-copy it (D6). Witnessed by `test-heavy.sh` arms 19b (red on the old
> selection), 19c, 19d and 19e.

The class comes from `--class` / `OPENWOP_HEAVY_CLASS`, or from a **fixed table
of owner names** so every existing caller keeps working unedited:
`drain:*`, `night:*`, `heartbeat:*`, `rm:*`, `smash-gate:*`, `*:train*` → train;
`*:ci`, `*:ci-quick` → pre-pr; `*main-health*` → health; `*:deploy*` → deploy;
anything else → agent. Tickets carry `class=` in their text; tickets written by an
older copy have none and are read by the same table.

No class pre-empts a running holder (no system surveyed does).

**Mixed versions on one machine.** During the rollout an older `heavy.sh` copy
(another repo not yet synced, or a long-running waiter that started before the
update) can share the queue. It knows nothing of classes. If the two copies
ranked differently, each could decide the other is next and both would wait
(no one runs), or both could decide they are next. **Decision: while ANY
queued ticket has no `class=`, every new copy serves by the old rule** (aged
heavy, then light, then heavy, FIFO by ticket name; `next_ticket_legacy`,
byte-compatible with the old `next_ticket`), so all copies compute the same
next waiter. Classes take effect once the last old ticket leaves the queue.
The alternative (resolve a mutual "you're next" by ticket age) was rejected:
it needs both copies to know about it, and the old one does not.
Witnessed by `test-heavy.sh` arm 18b (red without the deferral).

### D3 — A maximum wait and a maximum hold per class

| class  | max wait | max hold |
|--------|---------:|---------:|
| train  |  4 h | 12 h (a bisecting train runs several gates under one hold) |
| pre-pr |  4 h |  3 h |
| prove  |  1 h |  2 h (ADR 1237: the daemon's speculative prover; added 2026-12-09, see the D2 correction) |
| agent  |  2 h |  2 h (a full backend vitest outside a gate, `vitest:full-backend`, is agent class) |
| health |  4 h | 1.5 h |

A waiter past its bound gives up **loudly**: exit 75, a stderr line naming the
class bound, and a `gave-up` row in the history. A holder past its bound has its
**whole process tree** stopped (TERM, then KILL after
`OPENWOP_HEAVY_KILL_GRACE_S`) and exits **124**; the slot is released. A killed
gate is red, so a train cannot merge on it: this never lets an untested tree
through. Overrides: `--max-wait`/`--max-hold`, `OPENWOP_HEAVY_MAX_WAIT[_<CLASS>]`,
`OPENWOP_HEAVY_MAX_HOLD[_<CLASS>]`; `0` = unbounded (the off switch).

**A merge is never cut in half.** `heavy.sh` exports `OPENWOP_HEAVY_PHASE_FILE`
to its command. `merge-train.sh` writes `merging` there before its first
`gh pr merge` and clears it after the last (a three-line hook in workstream B's
file, kept that small on purpose). While the file reads `merging`, a passed max
hold is **deferred**, announced once, for at most `OPENWOP_HEAVY_PHASE_GRACE_S`
more (default 3600; 0 = no bound). A train stopped between two merges would
leave `main` with only part of a gated train. Witnessed by `test-heavy.sh`
arm 21a (red without the deferral, and red if merge-train stops writing it).

### D4 — Leases with a heartbeat and a fencing token; deadlock-proof nesting

The holder writes a fencing token (a counter in the state dir plus its pid) into
the owner file and renews `lease` every `OPENWOP_HEAVY_RENEW_S` (20 s). A waiter:

- replaces a slot whose holder pid is dead at once (as before), or whose dir has
  had no owner file for `OPENWOP_HEAVY_ORPHAN_S` (a crash between `mkdir` and the
  owner write used to wedge the queue forever);
- replaces a slot whose lease is older than `OPENWOP_HEAVY_LEASE_TTL_S` (120 s)
  **only after it has itself watched it stay stale for another TTL while awake**.
  A waiter whose own polls show a gap (a laptop sleep) starts counting again, so
  a sleep never reads as a dead holder;
- replaces under a steal lock, and only if the identity it judged stale is still
  the one there, so two waiters cannot both steal and remove each other's slot.

A holder whose token is gone has **lost** the slot: it stops its command, exits
124, and never removes the slot (cleanup compares tokens, not pids). A slot
written by an older copy has no lease and is judged by pid alone.

**Nesting** is unchanged (`OPENWOP_HEAVY_HELD` + ancestry), extended to beside
jobs. **Isolation** is new: a run that moves the slot dir must also move the
queue and state dirs and set `OPENWOP_HEAVY_FOREIGN_SLOTS`, or `heavy.sh` exits
64 at once. A half-isolated self-test would queue behind the real machine while
running inside the real holder: the kicktodo deadlock class. `test-heavy.sh`
isolates every path, pins memory pressure, and has a hard watchdog
(`OPENWOP_HEAVY_TEST_TIMEOUT_S`, 600 s) so a hang fails red in minutes, not hours.

The foreign-slot wait of #6584 (another repo's `~/.heavy-slot`) is carried in
this rewrite unchanged, with its tests.

### D5 — Beside runs, default off

With `OPENWOP_HEAVY_BESIDE=on`, a `--light` `pre-pr` or `agent` job may run
**beside** the holder at background priority (`taskpolicy -b`, else
`nice -n 15`), one at a time (`<state>/beside`), only while memory pressure is
normal (level 1) and the holder's own **load history** shows room: the highest
1-minute load average it sampled over its last `OPENWOP_HEAVY_BESIDE_MIN_SAMPLES`
renewals, plus one, is at most `OPENWOP_HEAVY_BESIDE_LOAD_PCT` (60) percent of
the cores. Otherwise one heavy job at a time. Beside grants are recorded with
`beside=1`.

Default **off**, because the report itself warns that extra load causes the
resource-affected flakes being fixed, and that no source measured vitest under
background QoS on M-series chips. P3 turns it on only after that benchmark.

### D6 — One canonical copy, and a check

openwop-app's `scripts/heavy.sh`, `scripts/test-heavy.sh` and
`scripts/check-heavy-canonical.sh` are the canonical copies (each says so in its
header). `bash scripts/check-heavy-canonical.sh [--canonical <dir>] <repo-dir>…`
compares a repo's copies byte for byte and prints `DRIFT`/`MISSING` with sha and
line counts (exit 1), or `ok` (exit 0). It never edits a repo. `test-heavy.sh`
no longer assumes a ci.sh shape, so the same bytes work in every repo. This PR
does not touch the other repos (measured today: kicktodo, casavoga and
myndhyve-app carry `2c4cccf5…`, openwop-app `8afe0798…`).

Copies of different versions share one slot safely during the transition: the
owner file keeps `pid=`, tickets keep `<epoch>-<pid>` and the ` [light]` suffix,
so an older copy still waits, prunes and replaces correctly. Only the ordering
between an old and a new waiter is approximate until each repo carries the
canonical copy.

### D7 — An append-only history

Every grant, give-up, nested run and unslotted run appends one 14-field TSV row to
`OPENWOP_HEAVY_HISTORY` (default `~/.openwop-heavy-state/history.tsv`): end epoch,
end UTC, owner, class, light, outcome (`ran`, `gave-up`, `expired`, `lost`,
`nested`, `unslotted`), waited s, held s, exit, host, pid, beside, load at grant,
token. `--status` prints a 24-hour summary per class; `--history N` the last N
rows. This is the journal the report found missing, and what P3 and the
report's "check each change against the night reports" need.

## Alternatives considered

- **Keep deploys in the slot at top priority.** Still waits behind the running
  holder (a train holds 30 min to 5 h), and pre-emption is unsupported everywhere.
  Rejected: a deploy needs a per-target mutex, which ADR 0991 already provides.
- **Move the frontend build into Cloud Build.** Removes local CPU entirely, but is
  a hosted build step; the brief requires builds to stay local. Rejected for now;
  reduced priority does the job.
- **Weighted admission by core and memory weights (report item 8 as written).**
  The right end state on a bigger machine, but on one 10-core laptop a gate costs
  nearly every performance core, so weights reduce to "one gate, maybe one
  background job". D5 is that reduced form, measurable through D7 first.
- **A daemon scheduler** (one process owning the queue). Cleaner ordering, but a
  new long-lived process to supervise on every machine, and every vendored copy
  would need it. Rejected: the file-based protocol stays compatible with copies
  already deployed.
- **Leases without the waiter-side awake window.** Simpler, but a laptop sleep
  would make every holder look dead on wake. Rejected.
- **`flock`.** Not on macOS by default.

## Safety properties (from the brief)

- *No untested tree merges*: nothing here touches what a train lands; a stopped
  or lease-lost gate is red (124).
- *A full run at least daily*: unchanged (Tracegate's > 24 h full lane).
- *Critical areas never pass on retry*: not affected.
- *A hole still suspends selection*: not affected.
- *Deploys ship only gated commits and never move production backwards*:
  `deploy.sh` preflight unchanged; deploy-queued still decides after the wait.
- *No freeze, ruleset or exclusive hold*: the deploy waits are per target and
  bounded; the slot gained bounds it lacked.

## Phases

| Phase | What | State |
|-------|------|-------|
| P0 | D1 deploys out of the slot (deploy-queued, deploy.sh build priority + local target lock + appended bus parent, `lib/deploy-target-lock.sh`, heartbeat wording) + `test-deploy-queued.sh` | this PR |
| P1 | D2–D4, D7 scheduler in heavy.sh + `test-heavy.sh` (isolation, watchdog, mixed-version ordering, merge-phase deferral with the merge-train.sh hook, sabotage-witnessed arms) | this PR |
| P2 | D6 canonical check; each repo copies the canonical files in its own PR; the environment-preflight workstream (report item 5) wires `check-heavy-canonical.sh` into each repo's preflight | check: this PR; rollout: follow-up |
| P3 | Benchmark vitest under `taskpolicy -b` beside a gate; read a week of D7 history; turn D5 on if it holds | follow-up |

## Open questions

1. Is 12 h the right train hold? A bisecting train of 8 PRs runs up to ~7 gates;
   at the contended 94-minute backend lane that is close. Watch `expired` rows.
2. Should a `gave-up` also post a bus note (report: "fails loudly")? Today it is
   stderr + history + the `--status` summary; the drain already reports exit 75.
3. `test-deploy-queued.sh` is not yet called by `ci.sh` (not in this ADR's file
   set). The tooling-self-test lane (report item 6, other workstream) should
   run it beside `test-heavy.sh`.
4. Beside admission uses the holder's own load samples. Is a per-class history
   of gate outcomes with and without a beside job a better signal once D7 has
   data?
