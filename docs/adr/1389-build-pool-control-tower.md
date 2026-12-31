# ADR 1389 — The build pool and the control tower

Status: Proposed (2026-12-29). Analysis and design only; each phase below lands as its own PRs.

Builds on ADR 0863 D9 (remote gate), 0880 (Tracegate), 0991 (release bus), 1166 (repo homes,
24/7 releases), 1232 (heavy slot), 1233 (gate-machine pool), 1239 (three-layer tooling split and
its 2026-12-28 correction), 1248 (foreign mutual wait) and 1253 (release manager retired).
Supersedes ADR 1233's scheduling half once P3 lands; 1233's land token (D2) and machine preflight
(D3) are kept.

## The request (user, 2026-12-29)

> Make it optional to choose which apps gate on the queue on the remote VM; have it just be one of
> the devices in the pool. Make sure the Tracegate UI shows what machine is deploying which
> projects, and that in the UI we can change the settings for where code is being built and
> deployed. Give us full control. This could be managed in the control tower.

Before that: "can we have all of our apps run on the VM using the same process we were using on
the local machines?" So the process stays the drain, `merge-train.sh` (batches, bisect, red
classification) and one heavy step at a time per device. What changes is *where* each heavy step
runs and *who* decides that.

## Context: what two months taught us

The evidence base is four research passes on 2026-12-29: every CI/release ADR listed above with
its correction notes; the tracegate-ci history (PRs #1–#71) and the open remote-gate PRs; the
tracegate-ui collector and write paths; and the operational record (night-report logs, the
heavy-slot history 12-04→12-29, 13,331 release-bus events, `gh` merge history).

### Measured (MacBook-Pro-48 unless stated)

| What | Number |
|---|---|
| Full openwop-app gate | median 40 min, p90 99 (12-20→12-28). Green gates on the bus: Pro-48 34 min, Air 42, Pro-4 112. The GCE VM did a full gate in 32 min in its two trial runs. |
| Heavy slot occupancy | ≥ 90 % busy on 17 of 25 days; 99–100 % on most days since 12-21. Share: openwop-app 56 %, DeckTalk 18 %, CasaVoga 14 %, Tracegate daemon ~5 %. |
| Queue wait | trains median 8 min (p90 2.6 h); pre-PR checks 22 min (p90 3.5 h); agent jobs 72 min (p90 4 h). 61 jobs gave up at the 4 h cap. Bisecting openwop-app trains held the slot 4–12 h; four hit the 12 h hold cap. |
| Full gates green | **3 of 136** (12-20→12-28). 87 of the reds were the backend suite red on **main**, not on a PR. |
| Classified red files (Dec) | 45 % fail alone (real), 47 % pass alone on a quiet machine (suite interaction), 8 % load. |
| Drain trains | 48 of 77 openwop-app trains red; 41 of those "the machine or main, not a PR". Exit codes that are not test reds: lock held by another train (9), slot give-up (2), 12 h hold cap (4), killed (10). Drain also stopped 34 times on expired gcloud auth. |
| Merges | median ~17/day early December; 62–153/day since 12-17, but through 121 `land/*` batch PRs that merge on static checks, targeted tests and `ci:quick`, **not** the full gate. |
| Deploys | failure rate ~13 % → ~35 % from 12-15 (85 failed, 42 rolled back of 240). 53 times the Air and Pro-48 started deploys to the same openwop-dev target within 90 min; known collisions 12-21/22 (×5, both sides rolled back), 12-27, and a duplicate in flight 12-29 03:20Z. |

**The first lesson is the uncomfortable one: capacity is not the binding constraint, signal is.**
A pool adds parallel capacity. It does not make main green, does not make the 47 % of reds that
pass alone go away, and does not bring merges back onto the full gate. ADR 1253 already said
"more hosts fix none of the repetition". The pool is still worth building, for the reasons in the
Decision, but this ADR does not claim it fixes throughput by itself, and P0 below is about the
signal, not the pool.

### The invariants (each was paid for)

1. **Land only the tree that was gated, by the machine that gated it,** with heads pinned by
   `--match-head-commit`; GitHub is the only writer to `main`. A remote verdict counts only after
   local acceptance (0880 D7, 1199 D3, 1233 D2, 0863 D9 P6; the 10-12 incident in 0991).
2. **One lander per train:** a create-only land token (1233 D2). Two devices may gate a train;
   only one lands it.
3. **Interrupted, partial or unverifiable is never green;** unreachable or busy means "gate
   elsewhere", never red (0991's SIGTERM false-green correction; 0863 D9).
4. **Verdicts and footprints never cross platform, arch or toolchain** (0880 D3/D8, tracegate-ci
   0.13). A Linux device runs its lanes whole until it has its own ledger.
5. **One verified toolchain per device** (Node major, npm 10.9.8, git/sed variants each caused
   reds: 1233 D3, 1230 D2, 1239), and controller/worker pinned by content hash, never run from the
   candidate (0863 D9 P6).
6. **One heavy step per device** (1166 D2, 1232). Sleep is not death: a lid-closed laptop is a
   stale lease, not a dead holder, and a merge is never cut in half.
7. **Machine-global state has one owner per machine** (slot, broker, packs, approvals): never
   move it in one repo while another repo still runs old code (1232 D6, 1239 R7).
8. **Two wait mechanisms that don't know about each other deadlock** (1248). One component
   decides order; nothing waits on a waiter.
9. **The bus is fail-open and advisory;** the only cross-machine wait is a deploy to the same
   target, and unattended deploys fail closed (0991 D4/D9 and its 12-22 correction).
10. **Never freeze `main`, never hold another machine's work** (AGENTS.md #4762).
11. **Approvals never travel** on the bus, in config or in a UI; holding a role is not an
    approval (0991 D8, 1166 D5/D10, 1239 rule 5).
12. **Deploys stay out of the heavy slot** (a per-target lock plus a bus lease), decide what ships
    after the wait, and never move production backwards (1232 D1, 0530).
13. **Cloud capacity has hard stops:** idle power-off, time bounds, the budget kill switch and the
    cost sentinel's allowlist; budget alerts lag by hours (0863 D9 P3, 1234).
14. **Every guard has a sabotage witness.** 1233's land guard first exited 0 silently and read as
    a granted token; the payload sha and 1028's shadow comparison also passed vacuously.
15. **Don't hard-code homes.** Release machines were reassigned five times between 12-05 and
    12-16 (1239 correction). Homes are data.
16. **Infrastructure outcomes are not reds.** A held lock, a slot give-up, a hold cap or a kill
    reported as RED parked PR heads in `drain-red.tsv` that had done nothing wrong.

### What exists today

| Piece | State |
|---|---|
| Heavy slot (`scripts/heavy.sh`) | one per Mac, classes + aging + caps; the only scheduler that works today. No memory guard on WSL. |
| Remote gate (0863 D9) | openwop-app scripts: one VM, one repo, one installed gate command. Busy or unreachable → gate on the Mac at once. Being ported to tracegate-ci: #70 (SSH worker, acceptance contract) and #71 (GCE provider). Neither merged. |
| Drain → VM | #8082 (per-repo `OPENWOP_DRAIN_REMOTE_GATE`) and #8098 (the Mac's slot is released while the VM gates). Neither merged. |
| Gate-machine pool (1233) | implemented 12-03 behind off switches, never enabled: Mac/launchd-bound, assumed the retired release-manager role, and its test is not wired into the gate. |
| Release bus | two formats. Every script writes openwop-app's `queue.json` (`active`, `productions`); tracegate-ci reads and writes `state.json` (`leases`). Nothing reads both. |
| Deployer | per-machine approval files plus the user's 12-27 decision in a memory note. tracegate-ci has fenced roles (`deployer:<repo>`), unused here. Nothing stops a second machine deploying a target. |
| tracegate-ui | read-only. On Pro-48 it shows only this Mac: the `tracegate` CLI is not installed, no project's `tracegate.config.json` names a bus, and it only understands tracegate-ci's bus format. Its write token can be read from `/api/config` with a forged Host header. |

## Decision

### D1 — Three roles, kept apart

- A **device** runs heavy steps: one at a time, in its own queue. Kinds: `mac` (its heavy slot),
  `ssh` (a Linux worker: the Windows PC under WSL2, any box) and `gce` (an `ssh` device the
  provider starts and stops). A device holds no GitHub merge rights and no deploy keys unless it
  is also a lander or deployer.
- A **lander** runs the drain and trains for a project: picks PRs, builds the train, sends each
  gate to a device, accepts the result, bisects, and lands. Today that is the project's home Mac.
- A **deployer** of a target (`run:<project>/<region>/<service>`, `hosting:<project>/<site>`) is
  the one machine that deploys it: a tracegate-ci fenced role, `deployer:<target>`.

The VM is just a device. So is each Mac (its own slot), and so is the Windows PC.

### D2 — The pool registry: one record, compare-and-swap, on the bus

A `pool.json` beside the bus state, written only by compare-and-swap on its generation (the
tracegate-ci roles pattern), each change also written as a bus event:

```
devices: { <id>: { kind, platform, arch, toolchain, reach, state: enabled|draining|disabled,
                   budget?, lastHeartbeat, queueDepth, current } }
projects: { <repo>: { lander, gate: { devices: [<id>…], prefer: fastest|order, fallback: local|wait },
                      targets: { <target>: { deployer } } } }
```

- **Opt-in is per project, per device.** A project gates only on the devices it lists. Default
  for every project: its lander's own device only, which is exactly today's behaviour.
- **No secrets in it.** SSH keys, service-account keys, approvals and tokens stay in each
  machine's own files. The registry names a device's pinned host key fingerprint, never a key.
- **Preconditions are checked, not trusted.** A project may list a Linux device only if the repo
  has Linux visual baselines (DeckTalk has Mac-only baselines today), and only if the device's
  toolchain fingerprint matches the project's pin. The check runs when the setting is saved and
  again before each gate.

### D3 — Scheduling: each device decides its own order

Following 1248, there is exactly one queue per device and nothing waits on top of it.

- A lander asks for a gate by putting a job (`repo, tree, train, class`) on a device's queue,
  chosen from the project's list: skip disabled, draining or over-budget devices; skip a device
  whose heartbeat is stale (sleep); then pick by `prefer` (default: the shortest expected finish,
  queue depth × that project's median gate time on that device).
- **A busy device queues the job instead of refusing it** (today's worker answers "busy" and the
  Mac gates at once). The lander gates locally only when no listed device can start it within a
  bound, or when the project says `fallback: local`.
- **On a Mac device the queue is its heavy slot:** remote jobs enter `heavy.sh` as class `train`
  with owner `pool:<repo>`, so local work and pool work share one order. The lander does not hold
  its own slot while its gate runs elsewhere (#8098).
- **Fair share per project on each device:** round-robin between projects with queued jobs, and
  one project's bisect gets at most the 90-minute share before another project's queued train
  runs (the 2026-12-06 decktalk starvation).
- **Bisect halves go to different devices at once** (1233 D6), each landed only by the lander.

### D4 — Trust is unchanged

A result from another device is accepted only under the #70 contract: it ran this request, on this
runner, under the pinned worker code, the tree was identical before and after, the artifact
digests match, and the gate it ran is the gate in the project's config. Remote results never enter
the lander's ledger (invariant 4). Each Linux device keeps and syncs its own Linux ledger, so its
own later gates can reuse its own verdicts.

### D5 — Health is reported, and infrastructure is not red

Each device heartbeats into the registry: state, queue depth, current job, load, free memory (by
the platform's own measure: `memory_pressure` on macOS, MemAvailable on Linux), toolchain
fingerprint, auth health (gcloud, gh) and, for `gce`, spend this month. A train's outcome carries
an explicit class: `green`, `red` (a PR), `red-main`, `infra` (lock held, slot give-up, hold cap,
killed, device lost). Only `red` parks a PR head.

### D6 — Deploys: one deployer per target, enforced

- `deployer:<target>` is a fenced role. `deploy.sh` and the heartbeat's `deploy-queued.sh` refuse
  a target whose role this machine does not hold. This is the guard the 53 Air/Pro-48 near
  collisions needed. Handover is the roles design's offer-and-accept: the receiving machine runs
  its own preflight before it accepts, and a running deploy is never killed by a takeover.
- **"Who deploys" is not "may deploy".** The standing approval stays a file the user writes,
  `~/.config/openwop/approvals/<repo>`. The registry and the UI never write or relay it.
- The same-target wait (0991 D9) stays as the backstop.

### D7 — The control tower (tracegate-ui)

**See everything (read):**
- devices: kind, state, platform, queue, current job, heartbeat age, auth health, spend;
- projects × devices: which devices each project gates on, its lander, the deployer of each
  target, main health, last merge path (full gate, `land/*` batch, docs lane, by hand);
- live gates and deploys per target, with stale leases greyed out, and drift where the record and
  reality disagree (the 12-29 case: the record said Pro-48 deploys openwop-dev, and the Air
  queued a deploy).

**Change it (write):**
- enable, drain or disable a device;
- a project's device list, order, `prefer` and `fallback`;
- a project's lander;
- offer a deployer handover (the receiving machine accepts).

**How a write works:** every write goes through the tool that owns the record (`tracegate pool
set …`, `tracegate role handover …`), never into the bucket directly. It is compare-and-swap
against the generation the UI showed, and an audit event on the bus names the machine and session.
Changes apply from the next job; nothing running is interrupted.

**Guards:**
- an `allowConfig` switch, off by default (like `allowSend`);
- a write token that `/api/config` does not hand out, with Host and Origin checked;
- typed confirmation for lander and deployer changes;
- every write disabled in demo and privacy modes.

**Never from the UI:** approvals, keys, freezes or holds, killing work, or changing another
machine's local files. A change to another machine is an offer it accepts.

The control tower is where this lives. The release bus is already drawn as the airport's control
tower, and its inspector is reachable from every view; settings open there and from ⌘K.

### D8 — One bus format

The pool and the UI need one picture. Until the scripts move to tracegate-ci's bus (1239 R-phases),
tracegate-ui reads openwop-app's `queue.json` through a feed plugin, and the registry lives beside
it. Once the scripts move, the plugin is deleted.

### D9 — Code home (per 1239 and its correction)

The device queue, registry, scheduling and acceptance go in tracegate-ci, cloud-free. GCE (#71),
static SSH and WSL are device providers. openwop-app keeps only its gate and install commands as
config. The UI work goes in tracegate-ui. tracegate-ci and tracegate-ui are public: no private
names, hosts or buckets in either.

## Alternatives weighed

- **The VM runs every repo's drain and lands too** (the full "move the factory" option). Rejected:
  it needs merge-capable GitHub credentials on a cloud VM, a Linux port of the launchd drain, and
  an always-on VM (about $530 a month at today's slot occupancy against a $200 cap), for the same
  queueing result as D3.
- **Enable ADR 1233 as is.** Rejected: it is Mac- and launchd-only, has no notion of a gate-only
  device, and assumed the retired release-manager role. Its land token and preflight are kept.
- **One second VM per repo.** Rejected by the user (2026-12-29): one pool, per-project opt-in.
- **Hosted CI runners.** Out of scope; ADR 1166's cost decision stands.

## Trade-offs

- A Linux device runs lanes whole until it has its own ledger, so each remote gate costs more test
  time than a warmed Mac gate. It runs in parallel with the Macs, and that is the gain.
- More devices make a red main show up faster and in more places. P0 exists for that reason.
- A registry everyone writes is a new shared record. Compare-and-swap, audit events and
  "apply from the next job" bound the damage of a bad write, and every write can be reverted the
  same way.
- **Cost.** The VM costs about $0.73 per hour while gating. At about 12 hours a day that is about
  $265 a month, over the $200 cap. At the cap the budget function stops it and its jobs go to the
  next listed device. The cap is the user's decision.

## Phases

Each phase has an exit test that is checked before the next phase starts.

| Phase | What | Exit test |
|---|---|---|
| **P0 — signal and sight** | Make main green and keep it green: stop trains for a repo while its main is red (exists), and route each red-main file to its owner. Report `infra` outcomes as not-red (D5). tracegate-ui: `queue.json` feed plugin (D8), close the `/api/config` token gap, PR caps (tracegate-ui #10). | Three consecutive green full gates on main. The control tower shows all three Macs, every deploy lease and every target. |
| **P1 — one device, one project** | Land tracegate-ci #70 and #71, and openwop-app #8082 and #8098. Re-provision the VM from the package. openwop-app trains gate on the VM first; the Mac's slot is free meanwhile. | Ten openwop-app trains gated on the VM, with acceptance records; no merge decided from an unaccepted result. |
| **P2 — device queue and registry** | Workers queue instead of answering busy. Per-repo gate specs, install dirs and caches on one worker. `pool.json` with heartbeats; `tracegate pool status/set`. DeckTalk gets Linux baselines (the user approves them once) and opts in. | Two projects share the VM with fair share. A sabotaged registry write (stale generation) is refused. |
| **P3 — the control tower writes** | D7 writes behind `allowConfig`. | Each write is visible to the other Macs within one bus poll, and the audit event names who made it. |
| **P4 — deployers enforced** | `deployer:<target>` roles; `deploy.sh` and `deploy-queued.sh` refuse without the role. Handover from the UI. | A deploy from a non-holder is refused (sabotage-witnessed); a handover moves the role with no deploy interrupted. |
| **P5 — the whole pool** | The Windows PC and the Macs serve pool jobs through their heavy slots. Bisect halves run in parallel on different devices. | A bisecting train's halves ran on two devices at once and landed only through the lander. |
| **P6 — one bus** | Scripts move to tracegate-ci's bus; the `queue.json` plugin and openwop-app's own bus code are deleted. | One bus format on every machine; the plugin is gone. |

## Open questions for the user

1. **The VM's monthly cap.** Raise it from $200 (about $265 a month at expected load), or keep it
   and accept that gates fall back to other devices late in the month?
2. **CasaVoga.** Its home is MacBook-Pro-4. Should its gates be allowed onto the pool, and should
   Pro-4 and the Air join as devices?
3. **Macs as devices.** Should another Mac's jobs run on this Mac's slot (P5)? A laptop that
   sleeps on battery drops its jobs back to the queue.
4. **Who may change settings from the control tower?** Any machine's UI, or only a project's
   lander and deployer machines?
5. **DeckTalk's Linux visual baselines** need your one-time approval before it can gate on a
   Linux device.

## Implementation record

| Phase | PRs | Notes |
|---|---|---|
| P0 | tracegate-ui #10 (PR caps) | open |
| P1 | tracegate-ci #70, #71; openwop-app #8082, #8098 | open |
