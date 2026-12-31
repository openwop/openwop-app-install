# ADR 1239 — Split the CI and release tooling into three layers

Status: Accepted (revised 2026-12-20; proposed 2026-12-09). The user decided Q1–Q4 on
2026-12-20; the plan is Revision 1's R0–R8.

Related: ADR 1237 (Proofline), ADR 0880 (Tracegate), ADR 1166 / 1229 (trains),
ADR 0991 (release bus), ADR 1169 F4 (review lane), ADR 0863 D9 (Windows PC gate).

Related (added 2026-12-20): ADR 1028 (adopt the tracegate-ci package; its P1–P4 are
this ADR's engine phases), ADR 1253 (prove-once pipeline; R5 waits for it).

> **DECIDED 2026-12-20 (user), after the architect review in Revision 1 below:**
>
> - **Q1, the factory repo:** YES. Plan `openwop-factory`. It is **public** (because of
>   Q3) and it is the **last** step (R5), after R1–R2 and after ADR 1253 settles.
> - **Q2, tracegate-ci's train, bus, role, pr and attest:** they STAY in tracegate-ci.
>   An import rule protects the test-selection core (R4).
> - **Q3, the white-label bundle:** the release tooling STAYS in the bundle. That is why
>   the factory must be public.
> - **Q4, who runs each fork's R1 sync:** each repo's assigned release machine. It posts a
>   bus note before each merge. (Not asked; the review's recommendation, adopted by the
>   coordinator on the user's decision.)
>
> The phase plan is Revision 1's R0–R8. The original P0–P6 table is kept below for the
> reasoning trail.

> **CORRECTED 2026-12-28 (user decision: "port this ASAP"): the remote gate goes to
> tracegate-ci, ahead of the factory.** The user asked for a GCP build server as a
> tracegate-ci option. The factory (R5) waits on ADR 1253, so the remote gate no longer
> waits for it. It is split along the line the Remote gate row below already drew:
>
> - **Engine (tracegate-ci):** the generic half: job frames and journal, source bundles,
>   payload pinning, the SSH transport with its pinned host key and forced command, the
>   worker, supervisor and result validation, and a train option to gate remote-first
>   with a bounded fallback to local. It makes no cloud call. This keeps the engine's
>   "never talks to a cloud" promise.
> - **Provider plugin:** GCE start/stop, the IAP tunnel and the budget-disabled flag,
>   loaded only when configured. It is the second tracegate-ci PR, outside the engine
>   core.
> - **Kit (openwop-app):** the install and gate commands (three `npm ci`s, `npm run ci`)
>   as config, then thin wrappers in place of `scripts/remote-gate*` once a released
>   tracegate-ci carries both halves.
>
> `gate-pool.*` (ADR 1233, never enabled) is not part of this move.

## Decision (summary)

The tooling that gates, merges and deploys our six repos is one tangle inside
openwop-app, copied by hand into five forks. Split it into three layers, each with
one owner and one way in:

| Layer | Home | Owns | Never does |
|---|---|---|---|
| **Engine** | `tracegate-ci` (npm, public, already a Claude Code plugin) | Deciding what must run: footprints, reuse, the ledger and its sync, the boot-phase split (P1), content proofs (P3), the prover (P4), red verdicts, the machine broker, the daemon | Merge, deploy, talk to GitHub or a cloud, know any app's data model |
| **Factory** | a new repo (working name `openwop-factory`), shipped as an npm package plus a Claude Code plugin | Running the release line: slot, trains, batches, review lane, release bus, deploy queue, drain/heartbeat/night jobs, machine setup, the release-manager, batch and review-lane skills | Decide which tests run (asks the engine); know how a given app deploys (calls the repo's own deploy command) |
| **Kit** | each repo (openwop-app first) | Its own invariants: the Proofline manifest sections, probes and rules, its `ci.sh` lane composition, its `deploy.sh` | Be copied into another repo |

The dependency points one way: **kit → factory → engine**. The engine keeps its
narrow, provable promise ("decides what runs; never turns a red green") because
nothing with merge or deploy power lives in it.

> **CORRECTED 2026-12-20 (Revision 1, B1): the engine row is not true of tracegate-ci
> today.** tracegate-ci 0.14.0 already ships:
>
> - a merge train that lands on `main` by compare-and-swap (`src/train.mjs`, since
>   2026-10-29);
> - the release bus on `gs://` through the gcloud CLI (`src/bus.mjs`, 2026-11-02);
> - cross-machine roles with fencing for the deployer (`src/role/`, 2026-11-27);
> - two commands that post GitHub commit statuses through `gh api` (`src/pr.mjs:141`,
>   `src/attest.mjs:84`).
>
> openwop-app's `deploy.sh` already calls `tracegate role check` before the traffic
> shift (`scripts/lib/deploy-role.sh:23`). So the "Never does" column fails on day one.
> The package also holds factory pieces this table gives to a new repo, and Alternative
> 1 below ("everything into tracegate-ci") is already half done. **The user decided
> (Q2) that these commands stay in tracegate-ci.** So the engine is the package as
> published. The narrow promise ("decides what runs; never turns a red green") belongs to
> its **test-selection core** (`predictor`, `ledger`, `recorder`, `red`, `broker`), and an
> import rule protects it (boundary rule 1, as corrected below). The factory owns the
> openwop-specific release line and uses the engine's train, bus and role primitives. It
> does not keep a second copy of them.

## Why now (measured 2026-12-09)

- **Five forks carry five drifting copies.** Against openwop-app `380e819f51`:
  `merge-train.sh` drifts ±773 to ±954 lines in four forks; `tracegate.mjs`
  ±284 to ±504; `ci.sh` ±155 to ±422. All four forked `heavy.sh` copies are the
  same stale commit, so the canonical-copy check would flag every one.
- **Three versions of the engine at once:** openwop-app's `package.json` pins
  `tracegate-ci` 0.11.1, its vendored copy is 0.12.0, and npm has 0.13.0, the
  release that keys reuse by platform (needed before any Linux/WSL ledger).
- **The documented sync path does not exist.** The release-manager skill names
  `scripts/sync-release-tooling.sh`; it was never merged (only on `ca13c638fd`).
- **Proofline's engine is in the wrong repo.** ADR 1237 itself says P1 belongs in
  tracegate-ci. `tracegate-proof.mjs` (P3) has no upstream counterpart, so no
  fork can get Proofline's speed-ups without another hand copy.
- **The release line is Mac- and path-bound.** launchd-only installers,
  `sed -i ''` in `deploy-queued.sh:170` (silently a no-op on GNU sed),
  hard-coded node and gcloud paths in the plists, and CasaVoga's STATUS.md tells
  agents to call `/Users/david/dev/openwop-app/scripts/heavy.sh`. The Windows PC
  (ADR 0863 D9) cannot join as-is.
- **The skills drift too.** CasaVoga carries a 787-line release-manager copy
  (±414); DeckTalk a 20-line stub; the review-lane agent exists only here.

> **CORRECTED 2026-12-20 (Revision 1, B2): the drift is lag, not divergence, and the
> copies are not made by hand.** Each fork file was compared, by git blob id, with every
> version of the same file in openwop-app's history. Eleven tooling scripts give 51 fork
> copies. **46 are byte-identical to some openwop-app version.** They are stale, not
> edited. Five are locally edited, and each is within ±24 to ±53 lines of its nearest
> upstream version:
>
> | Fork file | Nearest upstream | Local lines |
> |---|---|---|
> | decktalk `merge-train.sh` | 2026-12-06 | ±53 |
> | myndhyve-app `merge-train.sh` | 2026-11-20 | ±30 |
> | casavoga `ci.sh` | 2026-12-06 | ±24 |
> | decktalk `ci.sh` | 2026-12-06 | ±49 |
> | myndhyve-app `ci.sh` | 2026-11-28 | ±26 |
>
> The ±773 to ±954 lines measured against HEAD are mostly openwop-app's own commits that
> have not reached the forks yet. The copies arrive through the white-label bundle
> (`scripts/build-whitelabel-zip.sh` → `openwop-app-install` or `sourceCarry`). They are
> not hand copies, although hand ports also happen (DeckTalk's "port openwop-app #6824",
> 2026-12-16). Alternative 2's "a copy with ±900 lines of local edits cannot be synced,
> only replaced" does not hold: `git merge-file` merges ±50 lines. (Measured
> 2026-12-20 against openwop-app `8b8a90c41c` and each fork's last-fetched release
> branch.)
>
> **CORRECTED 2026-12-20, "the documented sync path does not exist":** it exists now.
> `scripts/sync-release-tooling.sh`, `scripts/release-tooling.list` and
> `scripts/lib/release-tooling.mjs` merged on 2026-12-16 (#6498, `d20615ee4b`), and the
> release-manager skill line that cites it is accurate. **It has never run.** No fork has
> a `chore/release-tooling-sync` branch or a `scripts/release-tooling.paths` file, and
> the only release-tooling PR in any fork is CasaVoga's manual #1239 (2026-12-10).
>
> **CORRECTED 2026-12-20, engine versions:** npm and the vendored copy are both 0.14.0
> now, but the root `package.json` still pins 0.11.1. Across the fleet the pins are
> 0.11.1 (openwop-app, kicktodo), 0.12.0 (decktalk, myndhyve-app, bookai) and 0.13.0
> (casavoga). myndhyve-app and bookai have no `tracegate.config.json`.
>
> **CORRECTED 2026-12-20, Mac-bound paths:** `sed -i ''` is still at
> `deploy-queued.sh:170`. Under GNU sed it becomes a silent no-op (`2>/dev/null ||
> true`). On a machine with no swap, heavy.sh's `swap_ok` returns 0 (it treats `none` as
> fine), so on WSL there is **no** memory guard at all, not a broken one. CasaVoga's
> `STATUS.md` no longer carries an absolute path. Its `.agents/skills/feature*` still
> name `/Users/david/dev/myndhyve/`.

## Alternatives weighed

1. **Everything into tracegate-ci.** One install. Rejected: puts merge, deploy,
   GitHub and GCP power inside the tool whose value is that it can never turn red
   green; ties a general tool to our cloud; and the release line changes weekly
   while the engine should be stable.
2. **A sync script (`sync-release-tooling.sh`) and keep forking.** Cheapest.
   Rejected as the end state: it is what was planned and never landed, and a copy
   with ±900 lines of local edits cannot be synced, only replaced. Kept as a
   stop-gap in P0.
3. **Git submodule of openwop-app's `scripts/`.** Rejected: drags app-only
   scripts (Cloud Run, Firebase) into every repo and couples their CI to our tree.
4. **Three layers (chosen).** Costs one new repo and a migration per fork;
   removes the copies for good.

## What moves where

### To the engine (tracegate-ci 0.14.0 → 0.15.0)

| From openwop-app | Lines | Into tracegate-ci |
|---|---|---|
| `scripts/lib/tracegate-recorder.mjs` boot-phase marks, entry hook | 450 | `src/recorder.mjs` (a generic `__tracegateBoot` / `__tracegateEntry` protocol; env names become `TRACEGATE_*` with `OPENWOP_*` aliases for one release) |
| `scripts/tracegate.mjs` P1 paths (`phaseKeys`, `bootFields`, `shadowBoot`, `decideP1`) | part of 1663 | `src/predictor.mjs` |
| `scripts/lib/tracegate-proof.mjs` (content proofs, digests, tombstones, store export/import) | 347 | new `src/proof.mjs` + `tracegate proof export|import`; the store transport becomes pluggable (directory, `gs://`, later S3) |
| P4 prover (`speculate_one` in `tracegate-daemon.sh`) | part of 702 | `src/daemon.mjs`, which already has the nightly lane and launchd/systemd/cron install; composition of what to prove is a callback the factory supplies |
| `backend/typescript/src/proofline/manifest.ts` canonical JSON + `diffManifests`; the rule interface in `kit/rules.ts` | ~120 of 368 | new `src/kit.mjs`: a manifest-diff primitive and a `Rule` interface (pure function over a manifest → result). The sections, probes and the five rules stay in openwop-app |
| `scripts/ci-width.mjs` | 169 | already covered by the broker's sampler + `lease --min-tokens`; delete after parity |
| `scripts/lib/tracegate-i18n.mjs` | 132 | already generic upstream; openwop keeps only its catalog paths as config |

Then openwop-app's `scripts/tracegate.mjs` fork, the vendored copy and
`tracegate-package.sh` (the shadow comparer) are **deleted**; `ci.sh` calls
`npx tracegate-ci` with `tracegate.config.json`.

### To the factory (new repo)

| Group | openwop-app files | Notes |
|---|---|---|
| Slot | `heavy.sh` (876), `check-heavy-canonical.sh`, `lib/broker-observe.sh`, `lib/ci-claims.sh`, `preflight-suite.sh` (804), `preflight-machine.sh` | heavy.sh becomes a thin client of the engine's broker; the slot and queue files move under one state dir (`$XDG_STATE_HOME/openwop-factory`, `~/Library/Application Support/…` on macOS) |
| Trains | `merge-train.sh` (1265), `lib/train-{compose,lock,delta,flaky,window}.*`, `train-ready.mjs`, `batch.sh` + `lib/batch-auto-plan.mjs`, `smash-*`, `conflict-sweep.sh`, `drain-main-health.sh` | App-specific steps (the three `npm ci` installs, the remote gate) become hooks named in the repo's `factory.json` |
| Review | `review-lane.mjs`, `.claude/agents/review-lane.md` | `lib/risk-rules.mjs` stays in each repo as config |
| Bus | `lib/release-bus.{mjs,sh}`, `bus-{actions,inbox,queue,reconcile,report-issue}.sh`, `factory-switch.sh`, `release-freeze.sh`, `lib/cut-lock.sh` | Converge on the engine's `tracegate bus` store; keep our `queue.json` CAS and per-target acquire in the factory |
| Deploy queue | `deploy-queued.sh`, `lib/deploy-{role,target-lock,ledger}.*`, `prune-logs.sh` | Calls `factory.json`'s deploy command; never a hard-coded `deploy.sh` |
| Scheduling | `night-run.sh`, `drain-backlog.sh`, `heartbeat.sh`, `setup-release-machine.sh` | Repo list from `~/.config/openwop/night-repos` only (no names in code); installers for launchd **and** systemd |
| Remote gate | `remote-gate*.mjs/.sh`, `gate-pool.*` (~3.2k lines) | The worker and controller are generic; the GCE VM start/stop stays a provider plugin |
| Skills | `release-manager` (+ `status.sh`), `batch`, `review-lane` | One copy in the plugin; repos stop carrying them, so the `.claude ↔ .agents` mirror check covers only repo skills |

> **CORRECTED 2026-12-19 (ADR 1253 D6):** `release-manager` is now a 300-line exceptions handbook and `status.sh` is deleted, so the drift this table describes is smaller than measured here.

> **CORRECTED 2026-12-20 (Revision 1, sizes at `8b8a90c41c`):**
>
> - `merge-train.sh` 1441 lines (was 1265), `tracegate.mjs` 1877 (1663), `heavy.sh` 906
>   (876), `preflight-suite.sh` 904 (804), `tracegate-daemon.sh` 996 (702),
>   `lib/tracegate-recorder.mjs` 627 (450), `lib/tracegate-proof.mjs` 543 (347). The
>   remote gate and gate pool are about 6.5k lines, not about 3.2k.
> - The forked `heavy.sh` copies are two versions (2026-12-03 and 2026-12-07), not one.
> - `test-heartbeat-smash-hold.sh` is wired now (`ci.sh:671`).
> - MyndHyve's ledger is `myndhyve/upstream.json` `sourceCarry.carriedFiles` (4668). It
>   is not a `CARRIED` list of 4,661 blob ids.
> - DeckTalk's lane is `decktalk/scripts/first-lane.sh`.
>
> **Bus and train rows (Q2):** the factory does not ship its own bus store or train
> engine. It converges on tracegate-ci's `bus` and `train` and keeps only the
> openwop-specific parts: per-target deploy acquire, the remote-gate hooks, batches and
> the review lane.

### Stays in openwop-app (kit + app)

`ci.sh` (its lane composition), `deploy.sh`, `preflight-deploy.sh`,
`deploy-canary.mjs`, `lib/deploy-{rollback,smoke,timing}.*`, `deploy.env*`,
everything under `backend/typescript/src/proofline/` except the two generic
pieces above, `proofline-kit-lane.sh`, `proofline-kit.json`,
`docs/PROOFLINE-KIT.md`, `lib/risk-rules.mjs`, `lib/selftests-lane.sh`.

### Per-repo config (new)

Each repo gains one `factory.json` beside `tracegate.config.json`:

```json
{
  "repo": "openwop/openwop-app",
  "home": "MacBook-Pro-48",
  "install": ["backend/typescript", "frontend/react"],
  "gate": "npm run ci",
  "quick": "npm run ci:quick",
  "deploy": { "command": "scripts/deploy.sh", "targets": ["run:openwop-dev/us-central1/openwop-app-backend", "hosting:openwop-dev/app"] },
  "riskRules": "scripts/lib/risk-rules.mjs",
  "trainEnv": { "unset": ["GOOGLE_API_KEY"] }
}
```

DeckTalk's `OPENWOP_VISUAL_ADVISORY=1`, CasaVoga's home machine (Pro-4) and each
repo's deploy command move from code and memory into this file.

## Phased plan

Each phase ships as its own PRs, gated as usual. **Nothing moves until the
Proofline follow-ups (P2, P3b, P1-enforce, prove-class, wsl-gate) have landed**:
moving code that is still changing doubles the work.

| Phase | What | Done when | Size |
|---|---|---|---|
| **P0 Stop the bleeding** (now, no moves) | Pin `tracegate-ci` 0.13.0 and re-vendor; fix `sed -i ''` in `deploy-queued.sh`; give heavy.sh a memory guard that works with no swap (WSL); land or delete `sync-release-tooling.sh` and fix the skill line that cites it; replace CasaVoga STATUS.md's absolute paths | One version of the engine everywhere in openwop-app; `test-deploy-queued.sh` wired into the gate | 1–2 days |
| **P1 Engine upstream** | Move the boot split, proof store, prover and kit primitives into tracegate-ci 0.14.0 with their tests; openwop-app runs the package in shadow beside its fork | 10 gates with identical selections (fork vs package, `tracegate-package.sh` shadow log) and zero misses | 1 week |
| **P2 Retire the fork** | openwop-app switches to `npx tracegate-ci`; delete `tracegate.mjs`, the vendored copy, `tracegate-package*`, `ci-width.mjs` | Gate green 5 days running on the package alone; Tracegate status unchanged per lane | 2–3 days |
| **P3 Factory repo** | Create it; move the slot, trains, bus, review lane, deploy queue, scheduling and skills with **their existing tests** (list below); add `factory.json`; openwop-app consumes it by version | openwop-app's own train and deploy run through the package for a week; the old scripts are 3-line shims that print the new command | 1–2 weeks |
| **P4 Fork migration** | One repo at a time, in drift order: DeckTalk (closest), MyndHyve, KickTodo, BookAI, then CasaVoga (with Pro-4, its home) | Each fork deletes its carried copies, updates its ledger (`upstream.json`, MyndHyve's `CARRIED` blob ids), keeps its `first-lane.sh` as a repo lane, and passes a train + deploy | 1–2 days per repo |
| **P5 Second machine** | systemd installers for daemon, drain and heartbeat; the Windows PC runs gates (ADR 0863 D9) and then the prover | A week of trains using the PC with no PC-caused red; prover results reused by both Macs | after the PC is set up |
| **P6 Remove the shims** | Delete the P3 shims and the `OPENWOP_*` env aliases | No caller in any repo (grep + one release of warnings) | 1 day |

> **CORRECTED 2026-12-20 (Revision 1): the R0–R8 order in Revision 1 replaces this
> table.** This order moves code before the fleet has converged and before ADR 1253 stops
> changing the same files. It also has no per-phase rollback. Its "3-line shims that
> print the new command" would break every caller (`drain-backlog.sh`, `heartbeat.sh`,
> the launchd plists, `test/setup/queueBehindGate.ts`, peer sessions); a shim must
> `exec` the new command. P1/P2 restate ADR 1028's switch to the package with a 10-gate
> bar. ADR 1028's bar (20 gates) is the one that holds.

## Tests that move with the code

A file moves only with its tests, and the tests run in the new home's CI before
the old copy is deleted:

- **To tracegate-ci:** `test-tracegate.mjs` (1209), `test-tracegate-report.mjs`,
  `test-tracegate-daemon-{plist,portability}.sh`, `test-broker-observe.mjs`,
  `test-ci-width.mjs`, the Proofline P1/P3 replay measurements, and the
  boot-mark test `adr0968-tracegate-boot-marks.test.ts` (as a fixture test).
- **To the factory:** `test-heavy.sh`, `test-preflight-{suite,machine,gate-age}.sh`,
  `test-merge-train-{bisect,flaky,allocate}.sh`, `test-train-{compose,ready}.sh`,
  `test-batch{,-auto}.sh`, `test-review-lane.mjs`, `test-release-bus.sh`,
  `test-night-run.sh`, `test-drain-main-health.sh`, `test-ci-claims.sh`,
  `test-selftests-lane.sh`, `test-remote-gate-*` (14), and the gate-tooling
  sections of `test-gate-tooling.sh`. Also the six **unwired** tests
  (`test-deploy-queued.sh`, `test-gate-pool.sh`, `test-heartbeat-smash-hold.sh`,
  `test-deploy-smoke.mjs`, `test-census.mjs`, `test-ci-banner.sh`): they are wired
  in the factory's CI on arrival, not left behind.
- **Stay in openwop-app, re-pointed:** `test/setup/queueBehindGate.ts` and
  `queue-behind-gate.test.ts` (resolve the slot through the package bin), the
  recorder setup files in backend and frontend, the Proofline kit and steward
  ratchets, and the `ci.sh`-parsing ratchets (`ci-gate-coverage`,
  `steward-lane-ratchet` and the ~10 lane-wiring greps).

Every move is sabotage-witnessed in its new home (break the code, see the moved
test go red) before the old copy is deleted.

## Boundary rules (enforced by tests)

1. tracegate-ci imports nothing that merges, pushes, deploys, or calls `gh` or a
   cloud CLI (a grep ratchet in tracegate-ci's own CI).
2. The factory never selects or skips a test file itself; it asks the engine.
3. No repo carries a copy of a factory or engine file; the canonical-copy check
   becomes "this path must not exist" after P4.
4. No script names a repo, a machine or an absolute home path; those live in
   `factory.json` or `~/.config/openwop/`.
5. Approvals never come from the bus or from config; deploy permission stays the
   user's `~/.config/openwop/approvals/<repo>` file or their yes in the session.

> **CORRECTED 2026-12-20 (Revision 1, Q2):**
>
> - **Rule 1 is an import rule, not a package-wide one.** tracegate-ci keeps `train`,
>   `bus`, `role`, `pr` and `attest`, which call `gh` and `gcloud` today. The rule now
>   reads: the test-selection core (`predictor`, `ledger`, `recorder`, `red`, `broker`)
>   imports nothing from `train`, `bus`, `role`, `pr` or `attest`, and nothing that calls
>   `gh`, `git push` or a cloud CLI. tracegate-ci's own CI enforces it with a grep ratchet
>   over the import graph. Unlike the original wording, this rule can pass on the day it
>   is added.
> - **Rule 4 is a target, not today's state.** The train, drain, heartbeat and bus scripts
>   name a fork 22 times, `scripts/` names a `MacBook-Pro` 5 times, and
>   `preflight-suite.sh:115` names a home path in a comment. Enforce it with a census
>   ratchet that only goes down (R2), not a "must be zero" test on day 1.

## Risks

- **A migration red reads as a product red.** Mitigation: every phase runs in
  shadow first (P1) or behind a shim that runs both (P3), and Tracegate misses
  during a migration are triaged before enforcement resumes.
- **MyndHyve's `CARRIED` ledger pins 4,661 blob ids**; moving a path breaks it
  until re-pinned. Mitigation: MyndHyve migrates in one PR that deletes the
  carried copies and re-pins together.
- **Two machines, one release line.** CasaVoga trains and deploys belong to Pro-4;
  its migration is done by, or with, the Pro-4 session.
- **Publishing the factory.** A public package exposes bucket names and our
  scheduling. Mitigation: bucket, project and paths are config, never defaults;
  the repo can start private.

> **CORRECTED 2026-12-20 (Revision 1):**
>
> - **Publishing:** the factory is **public** (Q1/Q3). The mitigation above (bucket,
>   project and paths are config, never defaults) is now required before the first
>   publish, not optional.
> - **Shared machine state (M4):** the heavy slot's state (`~/.openwop-heavy-state`,
>   whose `history.tsv` holds every repo's jobs), the bus bucket and
>   `~/.config/openwop/approvals` are shared by every repo on a machine. Moving any of
>   them in one repo while another repo still runs the old code gives two slots, and two
>   heavy jobs run at once. They move only in R7, after every repo on that machine runs
>   R5 code.
> - **Bootstrap (M3):** the factory merges its own upgrades, so a bad release cannot
>   land its own fix. An in-tree fallback switch stays until R8.
> - **`factory.json` `"home"`:** release machines were reassigned five times between
>   2026-12-05 and 12-16. Keep the home machine in `~/.config/openwop/` or the engine's
>   `deployer` role, not in a committed file that needs a PR and a train per handoff.

## Revision 1 (2026-12-20) — architect review: converge first, extract last

### What the review found

**Blockers** (all three now resolved by the user's decisions above, or sequenced):

1. **B1. The engine line did not match the real engine.** tracegate-ci already holds the
   train, the bus, deployer roles and GitHub status posting (see the correction under
   the summary). The original plan would have left two trains, two buses and two role
   stores. → Q2: they stay in tracegate-ci, and boundary rule 1 becomes an import rule
   (R4).
2. **B2. The remedy was chosen against a wrong diagnosis.** The drift is lag, not
   divergence (46 of 51 copies are unedited upstream versions). The cheap path
   (Alternative 2) landed on 2026-12-16 and has never run. → R1 runs it first. Its data
   shapes R5.
3. **B3. The release tooling ships in the public white-label product.**
   `build-whitelabel-zip.sh` keeps `scripts/`, so a private factory would leave the
   public bundle calling a package its adopters cannot install. → Q3: it stays in the
   bundle. Q1: the factory is public.

**Majors:**

4. **M1. Sequencing with ADR 1253.** Its D1 stage verdicts, D3 composed trains, D4
   build-once deploys and D6 release controller are being built in the same files
   (`merge-train.sh`, `deploy.sh`, `drain-backlog.sh`, `heartbeat.sh`). R5 waits for them.
5. **M2. Duplication of ADR 1028.** The engine phases are ADR 1028 P1–P4, with its
   20-gate bar.
6. **M3. No rollback, shims that print, and a bootstrap trap.** Each phase now has a
   rollback. The shims `exec` the new command. An in-tree fallback switch stays until R8.
7. **M4. Shared machine state.** State paths do not move until R7.
8. **M5. Stale facts in P0.** Corrected inline. R0 is the current list.

**Minors:** the `sed` and no-swap items (R0), rule 4's census (R2), the `"home"` field
(see Risks), and the adopter boundary checks (`myndhyve/scripts/check-boundaries.mjs`,
DeckTalk's `verify.mjs`), which need the same one-time teaching that
`sync-release-tooling.sh` step 4 already does for any moved path.

**What stands:** the three-layer dependency direction, "a file moves only with its tests,
sabotage-witnessed", boundary rule 5 (approvals), and CasaVoga migrating with its home
machine.

### Phase plan (least risky first)

Every phase is one or more ordinary PRs through the owning repo's own gate and train.
**No phase holds `main`, freezes merges or blocks another repo** (AGENTS.md #4762). Each
repo keeps shipping on its current tooling until its own step lands.

| Phase | What | Done when | Rollback | How shipping continues |
|---|---|---|---|---|
| **R0 Hygiene** (openwop-app only, no moves) | GNU-safe `sed` in `deploy-queued.sh:170`. Wire `test-deploy-queued.sh` into the selftests lane. A `MemAvailable` guard in heavy.sh where there is no swap. Root `package.json` pin 0.11.1 → 0.14.0 (matches the vendored copy). | One engine version in openwop-app. The test is wired and sabotage-witnessed. | `git revert` of each PR. All are independent. | Unchanged. These are small PRs through the normal train. |
| **R1 Converge the fleet with the tool we have** | Run `sync-release-tooling.sh --dry-run` for all five forks. Then one fork at a time, closest first (casavoga and kicktodo, at upstream 2026-12-06), make a real PR through **that fork's** gate. Each repo's assigned release machine runs its own sync and posts a bus note before each merge (Q4). Each conflict is recorded as input to R2. | Each fork's tooling blobs equal openwop-app at one recorded sha, except the five hook sites. The tool runs on a schedule (`night-repos` configured on each release machine). | Revert the fork's single sync commit. The tool never touches a fork's `main` directly. | Each fork ships on its old tooling until its sync PR merges, then on the new. |
| **R2 Kit seams in openwop-app** | Turn the five local-edit sites into declared hooks: `ci.sh` sources an adopter lane hook (DeckTalk's `first-lane.sh` pattern), and `merge-train.sh` reads hook points and train env from a per-repo config whose defaults equal today's behaviour (the seed of R5's `factory.json`). Repo and machine names move to config. Add a census ratchet for repo, machine and home-path names. Re-run R1. | All 51 copies identical at one sha. `check-heavy-canonical.sh` generalised to every synced file. The census only goes down. | Revert. Absent config means today's behaviour, so a revert changes nothing at runtime. | As in R0. Forks pick it up through the R1 tool. |
| **R3 Engine convergence = ADR 1028 P1–P4** | After ADR 1237 P2/P3b and ADR 1253 D2 land: move the boot split, proof store and prover primitives into tracegate-ci with their tests. openwop-app runs the package in shadow beside its fork, then switches lane by lane. | ADR 1028's bar: 20 gates with identical selection and zero misses. Then 5 green days on the package alone. | `OPENWOP_TRACEGATE_IMPL=fork` keeps the in-tree predictor runnable for 14 days after the switch. Revert the pin. | Tracegate already runs a lane whole on any failure, so a shadow mismatch cannot turn red into green. |
| **R4 The engine's import rule** (tracegate-ci) | Q2: train, bus, role, pr and attest stay. Add the rule 1 grep ratchet over tracegate-ci's import graph, with a sabotage witness. | The ratchet passes and goes red on a planted import. | Revert the ratchet PR in tracegate-ci. | Unaffected. |
| **R5 The public `openwop-factory` repo** (committed by Q1; last code step) | **Starts only after R1–R2 are done and ADR 1253's D3/D4/D6 have landed** (the files stop changing). Create the public repo and move the slot, trains, batches, review lane, deploy queue and scheduling **with their tests**. Converge on tracegate-ci's train, bus and role, with no second copy. openwop-app consumes it at an **exact pin**, and the white-label bundle carries the pin (Q3). Bucket, project and paths are config, never defaults. **State paths, bucket and approvals paths stay unchanged.** | openwop-app's own trains and deploys run through the package for 14 days with no package-caused red. | `OPENWOP_RELEASE_LINE=intree` selects the in-tree copy, which stays runnable and tested through R8. Revert the pin. The old paths are shims that `exec`, never print. | The fallback switch means a bad factory release can always land its own fix. |
| **R6 Fork migration** | The R1 sync tool now carries the version pin and the shims instead of the files, one fork at a time, closest first, with CasaVoga's done by its home machine. | Each fork passes a train and a deploy on the package. | Revert the fork's sync commit (back to the R2 byte-identical copies). | Per fork, as in R1. |
| **R7 State and second machine** | Only once every repo on a machine runs R5 code: move the slot state if still wanted, with one release that reads both paths. Add systemd installers. The Windows PC joins (ADR 0863 D9). | A week of trains on the PC with no PC-caused red. | The read-both-paths window. Keep the launchd installers. | Unaffected. Machines migrate one at a time. |
| **R8 Remove shims and fallbacks** | Delete the in-tree fallback, the shims and the `OPENWOP_*` aliases. | No caller in any repo (grep census at zero, plus one release of warnings). | Revert. | Unaffected. |

**R5 is committed, not optional** (Q1). It is still sequenced after R1–R2 and after ADR
1253 settles. R1–R2's sync record is an **input to R5's design**: which files really
diverge, which hooks the forks use, and how often a sync conflicts. It is not a go/no-go.
Collect 30 days of it, starting when R1 is complete, and state it in R5's design note:
the scheduled sync's conflicts per run, the hooks each fork uses, and any file that would
not converge.

### What stays where

- **Every repo (kit):** its `ci.sh` lane composition and adopter lane hook, `deploy.sh`,
  `preflight-deploy.sh`, the deploy canary, rollback and smoke, `deploy.env*`, its
  per-repo config, `lib/risk-rules.mjs`, its Proofline manifest sections, probes and
  rules, and its adopter boundary check.
- **tracegate-ci (engine):** test selection, the ledger and its sync, the recorder (with
  the boot split), proofs, the prover, red verdicts, the broker and the daemon. It also
  keeps train, bus, role, pr and attest, under the import rule (Q2).
- **openwop-factory (public, from R5):** the openwop release line (slot client, train and
  batch composition, review lane, deploy queue, drain, heartbeat, scheduling, machine
  setup), built on the engine's primitives. Until R5, openwop-app holds it and ships it to
  the forks only through `sync-release-tooling.sh`. The white-label bundle carries it
  before and after R5 (Q3).

## Open decisions (for David)

- [ ] Factory repo name, and private or public (recommend: private to start,
      `davidscotttufts/openwop-factory`, beside tracegate-ci).
- [ ] Distribution: npm package + Claude Code plugin (recommended), or plugin only.
- [ ] Does heavy.sh retire fully into the engine's broker (recommended, after a
      shadow month), or stay a factory script?
- [ ] One bus store: keep `gs://openwop-dev-release-queue` as the factory default,
      or move to the engine's `tracegate bus` store format.
- [ ] Order of fork migration (recommend: DeckTalk, MyndHyve, KickTodo, BookAI, CasaVoga).

> **DECIDED 2026-12-20 (user), so the list above is closed:** public, not private (Q1/Q3).
> Distribution stays npm package plus Claude Code plugin, as recommended. On the bus
> store, the factory converges on the engine's `tracegate bus` (Q2) and keeps
> `gs://openwop-dev-release-queue` only as openwop's configured value, never a default.
> On heavy.sh and the broker, a shadow month of heavy.sh as a broker client happens
> inside R5. Fork order is closest first (R1/R6). These came out of Revision 1 rather
> than the original list:
>
> - [x] Q1: plan `openwop-factory`, public, last (R5).
> - [x] Q2: tracegate-ci keeps train, bus, role, pr and attest, under an import rule.
> - [x] Q3: release tooling stays in the white-label bundle.
> - [x] Q4: each repo's assigned release machine runs its R1 sync, with a bus note
>   before each merge.
