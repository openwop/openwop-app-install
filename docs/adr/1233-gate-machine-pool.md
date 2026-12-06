# ADR 1233 — The gate-machine pool: pull-based trains, sharded backend lane, speculation

Status: Accepted (implemented behind off switches, 2026-12-03; NOT enabled on any machine)

Workstream F of the 2026-12-03 CI fixes: items 12, 13 and 14 of the plan in
`openwop-ci-research/reports/Local CI gating best practices.md` (the "Tier 2"
items, the only ones that need a second Mac). Builds stay on the local Macs
(MacBook-Pro-48, MacBook-Pro-4, Davids-MacBook-Air). There is no cloud runner:
the bucket holds small JSON records and, for the sharded lane only, test-report
blobs. A merge is never decided on another machine's word; a shard's results ARE
trusted from a pool Mac once checked (D4, "Trust model").

## Context

MEASURED (the report's diagnosis, 2026-12-03): a green full gate takes 27.5 min,
but the median PR waits 22.4 h to merge, the READY backlog is 81 and grows ~30/day,
and each Mac drains only its own repos through ONE machine-wide heavy slot. The
backend vitest lane is 14–21 min of a full gate (17.8 min on full runs). A red
train is bisected serially: each half is a full gate, one after the other.

Three of the plan's items need more than one machine:

| Item | Change | Problem it removes | Evidence |
|---|---|---|---|
| 12 | Pull-based gate pool: any ready Mac pulls the next train | one laptop is the single point of failure | Turo's third Mac halved queue times ([Turo](https://medium.com/turo-engineering/improving-our-ci-cd-with-github-actions-4156a8e143aa)); Buildkite-style queue agents scale close to linearly (research note `local_runner_scheduling.md` §"second machine") |
| 13 | Shard the backend lane: `vitest --shard=i/n --reporter=blob` + `--merge-reports` | 17.8 min backend lane on full runs | [Vitest: improving performance](https://vitest.dev/guide/improving-performance); Contentstack cut 15 → 4.5 min (`local_runner_scheduling.md`) |
| 14 | Two-machine pipelining: gate train k+1 on top of k; gate both bisect halves at once | serial train latency | Zuul/GitLab/GitHub prefix speculation, Bors "one running one queued" (`merge_queues.md` §1, §"partial parallelism with two machines") |

What already exists, and is reused rather than duplicated:

- **ADR 0991, the release bus** (`gs://openwop-dev-release-queue`): one bucket,
  create-only events, generation-matched writes, leases that read STALE when they
  expire, and the D9 lesson that a *conditional write* is the atomic step that
  decides who goes first. The pool lives in the same bucket under `pool/`, uses
  the same primitives (`gcloud storage cp --if-generation-match`), and publishes
  its lifecycle as `kind:"pool"` bus events through `release-bus.mjs publish`.
- **ADR 0863 D9, the SSH/VM remote gate** (merged, inactive). Its rules carry
  over: a candidate is identified by an exact tree; transport trust is not in the
  returned JSON; job data is validated as data and never executed; an acceptance
  record lives OUTSIDE the candidate's worktree; an interrupted run is never
  GREEN; "red is final" where a second local chance could merge what a gate
  failed. What does NOT carry over is its transport: D9 ships a source bundle to
  one trusted VM and imports a remote verdict. The pool needs neither, because
  every Mac rebuilds the train itself from `origin` and runs the unchanged local
  gate. The pool imports no verdict for *merging*; it imports test-report blobs
  only for the sharded lane, and verifies them (D4).
- **merge-train.sh's exact-tree rules** (ADR 0880 / 0976 / 1199): build on
  `origin/main` + PR heads; land only if `main` is still the base; recheck every
  head and merge with `--match-head-commit`; afterwards `main`'s tree must be the
  gated tree. The pool calls merge-train; it does not reimplement it, except for
  the speculative lander (D5), which applies the same three rules.

## Decision

### D1 — A train is a job on the bus; machines pull (item 12)

`scripts/gate-pool.sh enqueue --prs 1,2,3` writes `pool/jobs/<id>.json`
(create-only; ids sort FIFO). A worker (`scripts/gate-pool.sh worker`, one job per
call; `loop` repeats) on any Mac:

1. runs the **machine preflight** (D3); a red preflight claims nothing;
2. writes its heartbeat `pool/machines/<host>.json`;
3. picks the oldest claimable job (no `done`, no live lease) — shard jobs first,
   because a coordinator is already waiting on them;
4. **claims it with a lease**: `pool/leases/<id>.json` written create-only, or at
   the generation it read when the previous lease is expired or released. Exactly
   one claimer wins an epoch; the epoch is the old one + 1;
5. runs `scripts/merge-train.sh <prs>` under `heavy.sh` (the local heavy slot
   still arbitrates this Mac), in the pool's own train worktree
   (`<checkout>-pool-train`), renewing the lease every `OPENWOP_GATE_POOL_RENEW_S`
   (300 s) for `OPENWOP_GATE_POOL_TTL_MIN` (20 min);
6. writes `pool/done/<id>.json` (create-only) with merge-train's verdict.

### D2 — Exactly one Mac lands a train; a lost lease is re-queued

- **The land token.** merge-train's `merge_train`, after its head recheck and
  before its first merge, calls `gate_pool_land_guard` (`scripts/lib/gate-pool-hook.sh`).
  Inside a pool job it runs `gate-pool.mjs land-token`, which passes only if this
  host holds the LIVE lease at this epoch AND it can create `pool/land/<id>.json`
  create-only (or that file already names this host and epoch: merge-train's own
  rebuild after a moved `main`). Everything else **fails closed**: a lost lease, a
  token another machine holds, an unreachable bucket. Outside the pool the hook is
  a no-op that makes no call.
- **A lost lease.** A lease that is not renewed expires and reads claimable, so
  the job is re-queued with no action from anyone. The old holder's next renew
  fails (the generation or the epoch moved); it then SIGTERMs its train's process
  group (merge-train turns TERM into exit 143 and cleans up, ADR 0991's correction)
  and records nothing. If it reaches the land guard first, the guard refuses.
- **The create-only token is the linearisation point.** A holder that read its
  lease as live, then lost it to a re-claimer, can still take the token if it gets
  there first; the re-claimer's land guard is then refused. So two machines can
  both *gate* one job, never both *land* it. A worker that claims a job whose
  token an earlier epoch holds does not gate: if every PR is MERGED it records
  `GREEN (recovered)`, else `STOPPED` with the PR states (a lander vanished
  mid-landing; a person checks `main`).
- merge-train's own checks then apply unchanged: `main` must not have moved, heads
  must be the gated heads, and `main`'s tree must be the gated tree.

### D3 — The machine preflight (a fresh checkout and an identical toolchain)

A worker claims only when all hold (`scripts/gate-pool.sh preflight` prints them):

- `node --version` equals `OPENWOP_GATE_POOL_NODE` when set (the pool's pin), else
  matches `.nvmrc`'s major;
- the checkout has no tracked changes, `git fetch origin` works, and `HEAD` IS
  `origin/main` (a pool gate runs main's own tooling — the D9 "a newer controller
  ran against an older worker" lesson). `OPENWOP_GATE_POOL_SYNC=on` lets the worker
  detach a DEDICATED pool checkout to `origin/main` itself; it is off, so a shared
  checkout is never moved;
- the heavy slot is free (`heavy.sh --status`), and `preflight-suite.sh --check`
  sees no competing suite.

The heartbeat records the toolchain, so `status` shows which Macs are ready and why
the others are not.

### D4 — The sharded backend lane (item 13)

`scripts/vitest-shard.mjs` runs and merges shards; `scripts/lib/vitest-shard-hook.sh`
is ci.sh's hook. With `OPENWOP_VITEST_SHARDS=n` (n ≥ 2), the pool on, at least one
other ready machine, and Tracegate NOT selecting files (a selected subset is
already cheaper than a sharded whole lane), the backend lane's parallel run
becomes a coordinator (`vitest-shard.mjs lane`):

1. derive a **recipe** for this tree that a helper can rebuild from `origin` alone:
   a base on `origin/main` plus `train: #N` merges of PR heads (fetched by
   `pull/N/head` and checked by sha). A tree with anything else (an allocation
   commit, local work) does not engage: the lane runs here as before;
2. queue shard jobs 2..n on the pool (`kind:"shard"`), with the recipe, the
   expected tree, and an **allowlist** of plain env values
   (`OPENWOP_SKIP_TESTCONTAINERS`, `OPENWOP_REQUIRE_WASI`,
   `OPENWOP_VITEST_EXCLUDE_LIST` as a repo-relative path). Job data is validated
   and never executed: shas are regex-checked, no command string travels;
3. run shard 1 here; helpers rebuild the tree, check it equals the expected tree,
   install with `npx -y npm@10.9.8 ci` when the lockfile stamp differs, build,
   sync the WASI asset, run `vitest --shard=i/n --reporter=blob`, and upload the
   blob, a manifest and their event-payload samples to `pool/shards/<run>/`;
4. wait up to `OPENWOP_VITEST_SHARD_WAIT_MIN` (40). A shard that did not arrive,
   or arrived from a non-matching machine, **runs here** — the lane never waits
   forever and never merges without it;
5. merge with `vitest --merge-reports`.

**The merged verdict holds only on one tree and one toolchain, and fails closed.**
`merge` returns GREEN only when every shard 1..n has a manifest and a blob whose
sha256 the manifest names, every manifest's `tree`, `node`, `platform`, `arch`,
`vitest` version and backend `package-lock.json` sha256 equal each other's and the
merging machine's, no shard ran on a dirty tree, the shards' files are disjoint
and their union IS `vitest list --filesOnly` on the merging machine, every shard
exited 0, and `--merge-reports` exits 0. Missing = exit 3 (INCOMPLETE), mismatch =
exit 4 (NOT COMPARABLE); neither is ever green.

**Trust model for shard results (stated plainly).** Unlike a train's merge, a
sharded lane DOES trust another Mac's word: a helper's blob says which tests passed,
and the coordinator cannot re-derive that without re-running the shard. What the
checks above establish is that the blob is complete, untampered in transit (its
sha256 is in the manifest), and from the same tree and toolchain. They do NOT make
a compromised or misbehaving helper unable to forge a green blob. The trust
assumption is ADR 0863 D9's: every pool Mac is one of the user's own machines,
running reviewed code from `origin/main` under the same account trust as the local
gate, with bucket write access limited to those accounts. A pool that admitted a
machine outside that boundary would need attestation the pool does not have, and
must not enable sharding.

Tracegate and the payload ratchet:
- **A sharded lane has Tracegate footprints from shard 1 only, and that fails
  safe:** it is never counted as a fully observed lane. Files the helpers ran have
  results but no footprint, so Tracegate can never reuse their verdicts on this
  run's evidence ("no footprint → will run next time"). The only cost is fewer
  reuses afterwards;
- the merge writes the vitest JSON report into the Tracegate run dir, so `report`
  sees every file's result; footprints exist only for shard 1's files. Files with
  a result and no footprint are "no footprint → will run next time" in
  `tracegate.mjs`, i.e. they are never reused on this run's evidence (safe
  direction: only fewer reuses);
- the helpers' event-payload samples are appended to the coordinator's
  `OPENWOP_PAYLOAD_AUDIT` dir, so the ADR 0702 ratchet sees the whole lane's
  samples, and its STALE check runs on a complete sample set.

### D5 — Speculation: gate train k+1 on top of train k (item 14a)

`OPENWOP_GATE_POOL_SPECULATE=on`. When a train k is running normally on ANOTHER
machine and train k+1 is next, a worker claims k+1 in `spec` mode (window 1: one
speculative train per running train, as Bors's "one running, one queued"):

1. gate `merge-train.sh --no-merge --no-bisect <k's PRs> <k+1's PRs>`;
2. read the gated train from its worktree: each `train: #N` merge on the first
   parent, so `P` = the tree after k's PRs, `T` = the whole tree, and each PR's
   gated head (`^2`). Any other commit (an ADR 1199 allocation) → not speculating;
3. wait, renewing its lease, for k's `done`;
4. land k+1 only if k is GREEN and `origin/main`'s tree **is** `P`, every head is
   the gated head, and it holds the land token; merge with `--match-head-commit`;
   afterwards `main`'s tree must be `T`.

Anything else — the speculative gate red (which may be k's fault), k red or lost,
`main` not at `P` because another writer landed — releases the lease with
`noSpec`, so the job is gated normally next. Correctness never depends on the
speculation being right: it only saves the re-gate merge-train would otherwise run
when `main` moved under it.

### D6 — Both bisect halves at once (item 14b)

`OPENWOP_GATE_POOL_PARALLEL_BISECT=on`, and only while at least two machines are
ready (heartbeats within `OPENWOP_GATE_POOL_MACHINE_LIVE_MIN`, 30 min). A pool
train of more than one PR is gated with `--no-bisect`. If merge-train reports
`the train is RED for #…` (and NOT a do-not-bisect stop, a not-a-PR red, or a red
on the remote gate, which stays final per ADR 0863 P6), the worker that recorded
the result splits it into two half jobs, which any two machines gate at once. Each
green half lands through merge-train as usual (a second green half finds `main`
moved and is rebuilt and re-gated, as in merge-train's own bisect).

When both halves of a pair are done, exactly one machine decides
(`pool/decide/<parent>.json`, create-only):
- **both halves RED → STOP**, split nothing further, and publish
  `both-halves-red`. One culprit makes exactly one half red; two reds are two
  culprits or the environment. merge-train's sibling verdict
  (`do-not-bisect:environment`) needs both halves' red packets in ONE Tracegate
  ledger, which two machines do not share, so the pool stops and a person runs one
  local bisecting train on those PRs;
- one half RED with more than one PR and the other GREEN → split the red half;
- anything else → nothing more.

Divergence from merge-train's in-process bisect, recorded on purpose: a green half
lands as soon as it is green, rather than after its sibling is gated. That is
still a full gate on the exact tree that lands, so no untested tree merges.

### D7 — Off by default; no behaviour changes until the rollout

| Switch | Default | On means |
|---|---|---|
| `OPENWOP_GATE_POOL` | off | enqueue / worker / shard lane do anything at all |
| `OPENWOP_GATE_POOL_SPECULATE` | off | D5 |
| `OPENWOP_GATE_POOL_PARALLEL_BISECT` | off | D6 |
| `OPENWOP_VITEST_SHARDS` | unset | D4 with n shards (needs the pool on) |
| `OPENWOP_GATE_POOL_SYNC` | off | the worker may detach its (dedicated) checkout to `origin/main` |

Off, `merge-train.sh` and `ci.sh` behave exactly as before: the two hooks return
at once without a bucket call (test-witnessed).

## Hook points in files other workstreams own

| File | Change | Lines |
|---|---|---|
| `scripts/merge-train.sh` | source `scripts/lib/gate-pool-hook.sh` if present (beside the remote-gate source) | 4 |
| `scripts/merge-train.sh` | in `merge_train`, after the head recheck, before the first merge: `gate_pool_land_guard "$TRAIN_TREE" \|\| exit 1` (guarded by `declare -F`) | 2 |
| `scripts/ci.sh` | source `scripts/lib/vitest-shard-hook.sh` if present (after `TG=`) | 2 |
| `scripts/ci.sh` | in `tg_vitest`, for the backend lane: call `vitest_shard_lane`; 10 means "not engaged, run as before" | 2 |
| `scripts/heavy.sh` | none: the worker *calls* `heavy.sh` and reads `--status` | 0 |

## Alternatives weighed

- **Push, not pull (the coordinator Mac assigns trains).** Needs one always-on
  coordinator, which is the single point of failure item 12 removes. Pull needs no
  coordinator; a closed lid only lets a lease expire.
- **One `queue.json` for jobs (as the bus's leases).** Every claim would contend on
  one generation. One object per job/lease means two claims of different jobs never
  412 each other; the bus's own D1 weighed the same trade the other way because its
  contention is a few writes an hour.
- **Ship the candidate as a bundle (ADR 0863 D9's transport).** Each Mac can rebuild
  the train from `origin` and the PR heads, which are public to every Mac, and the
  rebuilt tree is checked by sha. A bundle would add a transport and a trust step
  for no gain.
- **Import a remote GREEN to merge.** Rejected (D9 trust boundary 3). The pool
  never merges on another machine's word: the machine that gated is the machine
  that lands. Shard blobs are the one import, and they are checked (D4).
- **Shard at the Tracegate level (merge footprints).** Footprints carry
  machine-local paths and timing; merging them is Tracegate work (open question 2).
  Until then sharded runs record footprints for the local shard only, which can
  only reduce reuse.
- **Full prefix speculation (window N, Zuul/GitLab).** Needs N builders; three Macs
  justify window 1. Uber measured 40–65 % of speculative builds wasted before a
  predictor; window 1 bounds the waste to one gate per red prefix.

## Safety properties (the brief's list)

- *No untested tree is merged.* Every landing — pool, half, speculative — is
  preceded by a full gate of the exact tree, and followed by merge-train's (or, for
  D5, the identical) `main`'s-tree-equals-gated-tree check. The sharded lane is
  green only when complete and comparable.
- *A full run at least daily, with its audit.* Unchanged: the pool runs the same
  `npm run ci`, whose Tracegate full-run backstop and random audit are untouched.
  Sharding runs only on full lanes (never under enforce).
- *Critical areas never pass on a retry.* The pool adds no retry of a red: a red
  is split (D6), re-queued as a normal gate (D5, a NEW gate of a different tree),
  or stops.
- *A Tracegate hole still suspends selection.* The pool does not touch Tracegate's
  ledger; sharded runs only add "no footprint" files.
- *Deploys ship only gated commits and never move production backwards.* The pool
  never deploys.
- *No freeze, ruleset or exclusive hold.* Leases are per job and expire; nothing
  stops another session or machine from merging. The land token is per job and is
  a fact about who already merged, not a lock on `main`.

## Implementation

| Phase | What | Evidence |
|---|---|---|
| P1 | `scripts/lib/gate-pool.mjs`, `scripts/lib/gate-pool-hook.sh`, `scripts/gate-pool.sh`; merge-train hook (D1–D3, D5, D6) | `scripts/test-gate-pool.sh` (offline; fake gcloud with atomic conditional writes; two clones as two Macs running the REAL merge-train.sh with a fake gh that merges into a throwaway origin). `--sabotage` re-runs it against copies with one guard removed each |
| P2 | `scripts/vitest-shard.mjs`, `scripts/lib/vitest-shard-hook.sh`; ci.sh hook (D4) | `scripts/test-vitest-shard.sh` (real vitest 4.1.12 on a six-file fixture, three shards). `--sabotage` likewise |
| P3 | Rollout (below) | the user's and each Mac's session |

**Review-lane block on `69120999d1`, fixed 2026-12-03:** the speculative lander's
prefix-tree check (`landSpec`) had no witness. Added a case where a peer lands a commit
on `main` after the prefix, and one where `git fetch` fails. Each asserts REQUEUE, a
`noSpec` release and nothing merged. `mainTree()` used to ignore a failed fetch and
compare a stale `origin/main`; it now returns null, which re-queues before merging and
reads as UNVERIFIED after. Two new sabotages (the check removed; the fetch failure
ignored) each go red.

**Recorded 2026-12-03 (offline, MacBook-Pro-48, background QoS):**
`scripts/test-gate-pool.sh` 66/66; `scripts/test-vitest-shard.sh` 29/29.
Sabotage witnesses: gate-pool 10 of 10 red (the speculative lander skips the prefix-tree check; a failed fetch reads as main's tree; claim ignores a live lease; claim without
a generation precondition; land token not create-only; land token skips the lease
check; renew never notices a lost lease; both-red halves split anyway; merge-train
skips the land guard; the hook trusts a bare exit 0), vitest-shard 6 (see the PR).

> **Found by the test, before any use: the land guard first failed OPEN.**
> `gate-pool.mjs` decided "am I the entry script?" by comparing `argv[1]` with
> `import.meta.url` without realpaths. Under macOS's `/var` → `/private/var`
> symlink they differed, so the module did nothing and exited 0, and the hook read
> exit 0 as a granted token: a pool train with no lease landed (the hand-run case),
> and two machines both "held" the right to land. Fixed twice: the entry check
> compares realpaths, and the hook now requires the grant line, so a silent exit 0
> is a refusal (its own test and sabotage). The same check in `vitest-shard.mjs`
> was fixed the same way.

## Rollout (what the user and the other Macs' sessions must do)

Nothing here is enabled by merging. In order, each step needs the user's yes in
the session that acts (ADR 0991 D8: a bus note never approves):

1. **Pin one toolchain on all three Macs.** Pick the node version (today
   MacBook-Pro-48 runs v22.13.1 under nvm; Homebrew node 23 shadows `.nvmrc` on
   some shells). Each Mac's session confirms `node --version` and
   `npx -y npm@10.9.8 --version` and posts it as a bus note. Set
   `OPENWOP_GATE_POOL_NODE=<that version>` in each Mac's pool environment.
2. **A dedicated pool checkout per Mac**, never the shared one:
   `git clone git@github.com:openwop/openwop-app.git ~/dev/openwop-app-pool`
   then `npx -y npm@10.9.8 ci` (backend) and `npm ci` (frontend, root). Confirm
   `OPENWOP_GATE_POOL=on scripts/gate-pool.sh preflight` prints green there.
3. **Bucket access.** Each Mac's gcloud account needs object read/create on
   `gs://openwop-dev-release-queue` (it already has it for the bus; the pool's
   `pool/` prefix needs nothing new). Add a lifecycle rule deleting `pool/` objects
   after 30 days (`pool/shards/` after 2) — a release-manager change.
4. **Shadow week, one switch.** On two Macs, `OPENWOP_GATE_POOL=on` and run
   `scripts/gate-pool.sh worker` BY HAND for queued trains the release manager
   enqueues. Watch `scripts/gate-pool.sh status` and the `kind:"pool"` bus events.
   Success = every job lands once, every result matches what a local train would
   have done, no `STOPPED (recovered)`.
5. **Unattended workers.** Only after 4: a launchd job per Mac running
   `OPENWOP_GATE_POOL=on OPENWOP_GATE_POOL_SYNC=on scripts/gate-pool.sh loop`
   from the dedicated checkout, and the drain loop enqueues instead of running
   `merge-train.sh` itself (a change to the drain loop, owned by the release
   manager).
6. **Parallel bisect** (`OPENWOP_GATE_POOL_PARALLEL_BISECT=on` on every worker),
   then **speculation** (`OPENWOP_GATE_POOL_SPECULATE=on`), each for a week, each
   judged on the night reports (red-train wall time; gates per landed PR).
7. **Sharding last** (`OPENWOP_VITEST_SHARDS=2`, then 3): first on the nightly full
   run only, comparing its merged verdict to an unsharded run of the same tree
   (they must agree file for file) before any train gate uses it.

Turning any of it off is the same variable set back to `off` (or unset); a job
already queued just waits, and its lease expires.

## Open questions

1. **Real-machine qualification.** Everything here is proven on one Mac with two
   clones and fakes for `gcloud` and `gh`. The real bucket's 412 semantics are the
   bus's (already qualified by ADR 0991), but cross-Mac clocks matter for lease
   expiry: a lease is compared to the reader's clock. A skew larger than a few
   minutes against a 20-minute TTL would let a peer re-claim early (still never
   double-land, D2). Measure skew in the shadow week.
2. **Tracegate footprint merging** for sharded runs (D4), so remote shards' files
   become reusable. Tracegate-owned.
3. **The sibling verdict across machines** (D6): shipping red packets with the
   `done` record would let the pool apply `do-not-bisect:environment` itself instead
   of stopping on two red halves.
4. **Priority between pool work and local work** on a Mac: the worker only claims
   when the heavy slot is free, so local work always wins. If the pool starves,
   the weighted scheduler of plan item 9 is the place to fix it, not here.
5. **Helper install cost.** A helper's first shard of a new lockfile pays a full
   `npm ci`; for a lockfile-changing train, sharding may be slower than not.
   Measure before enabling sharding on train gates (rollout step 7).
