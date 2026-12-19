# ADR 1239 — Split the CI and release tooling into three layers

Status: Proposed (2026-12-09)

Related: ADR 1237 (Proofline), ADR 0880 (Tracegate), ADR 1166 / 1229 (trains),
ADR 0991 (release bus), ADR 1169 F4 (review lane), ADR 0863 D9 (Windows PC gate).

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

## Open decisions (for David)

- [ ] Factory repo name, and private or public (recommend: private to start,
      `davidscotttufts/openwop-factory`, beside tracegate-ci).
- [ ] Distribution: npm package + Claude Code plugin (recommended), or plugin only.
- [ ] Does heavy.sh retire fully into the engine's broker (recommended, after a
      shadow month), or stay a factory script?
- [ ] One bus store: keep `gs://openwop-dev-release-queue` as the factory default,
      or move to the engine's `tracegate bus` store format.
- [ ] Order of fork migration (recommend: DeckTalk, MyndHyve, KickTodo, BookAI, CasaVoga).
