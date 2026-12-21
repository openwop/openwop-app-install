# ADR 1210 — The adopter test contract

Status: Accepted (2026-12-03, the user, in the release manager's session: "Yes, do
these immediately"). D1, D2 and D3 are implemented in parallel by separate PRs, each
citing "ADR 1210 D1/D2/D3". Builds on ADR 0863 D9 (pinned visual baselines), ADR 1031
(adopter seams), ADR 1166 (release schedule and the heavy slot) and the smash-merge
deploy hold (`scripts/smash-merge.sh`, user decision 2026-11-30).

## Context

openwop-app's tooling (`scripts/ci.sh`, the e2e visual lane, the git hooks, the
release-manager scripts) is carried by every downstream white-label fork: kicktodo,
decktalk, myndhyve-app, bookai and casavoga. They pick it up through releases and the
release-tooling sync (#6498). Nothing defines which parts of that tooling a fork may
change and which it must keep, so each fork drifted in its own way.

Measured 2026-12-03. Overnight, every Air-repo train went red on problems upstream had
already fixed. Three test problems specific to the forks also surfaced:

1. **Visual baselines diverged.** openwop-app keeps every e2e screenshot as a
   `-darwin` + `-pinned` pair: 57 pairs, 12 in `route-snapshots.spec.ts-snapshots`
   and 45 in `design-system.spec.ts-snapshots`. The `ci.sh` step "pinned visual
   baselines: every -pinned image was rendered beside its -darwin twin (ADR 0863 D9)"
   (`scripts/check-pinned-baselines.mjs`) checks the pairing against
   `frontend/react/e2e/pinned-baselines.lock.json`. The forks do not match it.
   Measured with `find frontend/react/e2e -name '*-<suffix>.png'`:

   | Repo | `-darwin` | `-pinned` | Unpaired |
   |---|---|---|---|
   | openwop-app | 57 | 57 | none |
   | kicktodo | 110 | 57 | 53 brand images have no `-pinned` twin |
   | decktalk | 55 | 110 | 55 brand images are `-pinned` only |
   | myndhyve-app | 57 | 57 | none |
   | bookai | 55 | 55 | none |
   | casavoga | 114 | 114 | none |

   The unpaired images are the forks' own `e2e/brand-snapshots/`. decktalk fails visual specs
   ("snapshot doesn't exist …-darwin.png") on any run without
   `OPENWOP_E2E_PINNED_WS=ws://127.0.0.1:3200/`. Measured: the decktalk train for #42
   on 2026-12-02 ran without it and failed 17 visual specs that way. That variable points at the Docker
   container `owci-pinned-pro48` (Chromium 148.0.7778.96). The failure reads as
   seventeen broken screens when it is one missing container.
2. **Fork checks run only on push.** kicktodo's own checks
   (`scripts/kicktodo-check.sh`, "the KickTodo-only gate; upstream never writes it")
   run only from kicktodo's `.githooks/pre-push`, never in `npm run ci`. A train can
   go green while a push fails. On 2026-12-03 a push failed on "0 kicktodo-* features
   in distributions/kicktodo.json" and on CMS integrity. Whether that was real
   breakage is not yet known. Either way the train, which is the merge gate, did not
   run the check.
3. **Deploy holds are never cleared automatically.** `scripts/smash-merge.sh` writes
   `~/.config/openwop/night-reports/smash-hold/<repo>`. A green
   `scripts/smash-gate.sh` clears it. `scripts/heartbeat.sh` and
   `scripts/deploy-queued.sh` read it and hold the repo's deploys. Nothing schedules
   the gate, so bookai's hold has stood since 2026-11-30. Holds written by hand (for
   example "held by openwop-app-14 …") use the same directory, so a scheduler must
   tell the two apart.

The common cause: upstream's tooling assumes upstream's tree, and a fork that differs
fails in ways that look unrelated to the difference.

## Decision

The adopter test contract is what a fork may rely on from upstream's test tooling,
and what it must provide in return. It has three parts.

### D1 — The pinned lane is the visual standard

- **`-pinned` baselines are the comparison standard** for the visual e2e specs, in
  openwop-app and in every fork. They are rendered by one pinned Chromium (the
  `owci-pinned-*` container), so they do not depend on the machine.
- **`ci.sh` finds or starts the pinned container.** When it cannot (no Docker, no
  image, the port is taken by something else), the visual lane fails with ONE clear
  message that starts `pinned visual lane not running: …` and names the cause. It
  does not fail per spec with "snapshot doesn't exist".
- **A ratchet refuses a baseline set that does not meet the contract.** Every visual
  spec's snapshot directory must hold a `-pinned` baseline for each screenshot it
  asserts. A fork with `-darwin`-only images (kicktodo's 53 brand images today) fails
  the ratchet with the list of missing `-pinned` files and the command that records them
  (`scripts/e2e-pinned-baselines.sh`).
- **The `-darwin` twins are left to the implementing PR.** It may keep them as a
  local-development convenience (fast runs on a Mac without the container, with
  `check-pinned-baselines.mjs` still enforcing the pairing where both exist), or
  retire them and the lock file's darwin hashes. Either is allowed by this ADR. The
  implementing PR records which, and why, as a correction note under this section.

### D2 — An adopter check slot

- An optional **`scripts/adopter-check.sh`**. When it is present, **both** `npm run
  ci` (as a named step whose failure fails the gate) and the pre-push hook run it.
  The same check therefore decides the train and the push.
- **Upstream ships none.** When the file is absent, `ci.sh` prints the step as
  skipped (`adopter check: SKIPPED — scripts/adopter-check.sh absent`) and continues.
  An absent slot is visible in the log, not silent.
- **Forks move their own checks into it.** kicktodo's `kicktodo-check.sh` becomes,
  or is called from, `scripts/adopter-check.sh`. Upstream never writes that file, so
  the release-tooling sync never overwrites it.
- The slot runs with the repository root as its working directory and the same
  environment as the other `ci.sh` steps. It must be tree-only or bounded; it is not a
  place for a second full suite.

> **CORRECTION 2026-12-12: D2 is implemented** by #6581, merged 2026-12-07 04:27Z
> (2026-12-06 11:27 PM ET) as `4dc735a043`, commit `9b62864e76`. This note is late.
> #6581 merged before this ADR did, so it could not add the note itself; it is added
> here instead, from #6581's diff and description.
>
> - **What landed.** `scripts/lib/adopter-check.sh` holds the contract as one
>   function, `adopter_check <root> <context>`, which `scripts/ci.sh` and
>   `scripts/git-hooks/pre-push` both source. `ci.sh` runs it as the named step
>   `adopter check: the fork's own scripts/adopter-check.sh (ADR 1210 D2)`, right
>   after the node_modules guards, so it also runs in `ci:quick`. The pre-push hook
>   runs it before it `exec`s `ci.sh`, so a red check refuses the push in seconds.
>   `scripts/build-whitelabel-zip.sh` adds `scripts/adopter-check.sh` to the ADR 1031
>   `ADOPTER_PATHS` guard, so the zip build fails if upstream ever tracks one.
>   `scripts/test-adopter-check.sh` is the behaviour test, run in the gate-tooling
>   steps.
> - **Differences from the text above:**
>   - The skip line reads `adopter check: none (skipped)`, not
>     `adopter check: SKIPPED — scripts/adopter-check.sh absent`. It is still
>     printed, so an absent slot is still visible in the log.
>   - A check that is present but not an executable file **fails** the gate, with a
>     message to `chmod +x` it or delete it. It does not skip, because a fork that
>     lost the x bit would otherwise go green having checked nothing.
>   - The check runs with stdin closed and with the hook's `GIT_*` variables unset,
>     and it sees `OPENWOP_ADOPTER_CHECK_CONTEXT=gate|pre-push`. Stdin is closed
>     because the hook's stdin carries git's ref lines.
>   - On a hooked push it runs twice, once in the hook and once in the gate. No
>     "the hook already ran it" variable was added, because that would be an
>     environment bypass of a gate step.
> - **Still open:** the forks move their own checks into the slot (kicktodo's
>   `kicktodo-check.sh`). That is the Rollout row, not D2.

### D3 — Automatic gates for held repos

- When the heavy slot is free and no train is running, **`heartbeat.sh` runs
  `smash-gate.sh`** for a repo whose hold file is a **smash hold**, meaning its
  content starts with `smash `.
- **Manual holds are never cleared automatically.** A hold file with any other
  content (for example "held by openwop-app-14 …") is reported and left alone.
- **A green gate clears the hold; a red gate keeps it and reports.** The report goes
  where heartbeat reports go today, naming the repo, the gated commit and the log.
- One automatic gate per repo at a time, through the heavy slot like any other gate.
  A red gate is not retried on the same commit; the next attempt waits for the
  default branch to move.

### Rollout

The three implementing PRs reach the forks through the next openwop-app release
(v0.24.0) and the release-tooling sync (#6498). Until a fork has synced, its own
workarounds stay. After the sync each fork does its part, listed below.

### Downstream conformance

Measured 2026-12-03 against D1 and D2:

| Fork | D1 (visual baselines) | D2 (fork checks) |
|---|---|---|
| kicktodo | Needs 53 `-pinned` renders (its brand images) | Must move `scripts/kicktodo-check.sh` into `scripts/adopter-check.sh` |
| decktalk | Needs 55 `-darwin` renders, **only if** D1 keeps the darwin twins; none if they are retired | No fork checks |
| myndhyve-app | Conforms already | No fork checks |
| bookai | Conforms already | No fork checks |
| casavoga | Conforms already | No fork checks |

Owners: kicktodo, decktalk, myndhyve-app and bookai belong to openwop-app-14 on
MacBook-Pro-48 (the user moved them from the Air on 2026-12-02). casavoga belongs to
the Pro-4 session (openwop-app-b1).

## Alternatives weighed

- **Per-fork fixes only (status quo).** Each fork patches its own copy of `ci.sh`,
  its hooks and its baselines. That is how the three forks drifted: the next tooling
  sync either overwrites the patch or conflicts with it, and the same night of red
  trains repeats. Rejected.
- **Make every fork keep the `-darwin` + `-pinned` pairs.** This would satisfy
  today's `check-pinned-baselines.mjs` unchanged. But `-darwin` images are recorded on
  whichever Mac ran `--update-snapshots`, so they cannot be the standard across
  machines, and a fork without a Mac cannot produce them at all. It keeps two sets in
  step for no gain in the gate. Rejected as a requirement; D1 still allows a repo to
  keep them as a convenience.
- **Run fork checks only in pre-push.** This is what kicktodo does now. The train is
  the merge gate, so a check that runs only on push lets the train go green on a tree
  the push then refuses, and a merge made by the train (or by GitHub) never runs it.
  Rejected; D2 runs the same check in both places.
- **Clear every hold automatically, manual ones included.** A manual hold records a
  person's or a release manager's decision, which a green gate does not answer.
  Rejected; D3 only touches smash holds, which a green gate was always meant to clear.

## Trade-offs

- D1 makes the visual lane depend on Docker and the pinned image wherever it runs.
  A machine without them gets one clear failure instead of a pass, which is the
  intended change, but it is a new prerequisite for running the full lane locally.
- D2 lets a fork add checks the upstream gate cannot see. A fork can make its own
  gate slower or stricter; that is its choice, and the step's name in the log shows
  where the time went.
- D3 spends heavy-slot time on gates nobody asked for. A smash hold exists precisely
  because a gate is owed, so the time is spent on work that was already due.

## Phased plan

| Phase | Scope | Acceptance |
|---|---|---|
| D1 | `ci.sh` finds or starts the pinned container; one `pinned visual lane not running: …` failure; baseline-set ratchet; the `-darwin` decision recorded as a correction note | A tree without the container fails the visual lane once with that message, not per spec; a fork-shaped fixture with only `-darwin` images fails the ratchet (sabotage witness); openwop-app's own tree passes |
| D2 | `scripts/adopter-check.sh` slot in `ci.sh` (named step) and in the pre-push hook; skipped and printed when absent | Absent ⇒ "SKIPPED" printed, gate continues; present and failing ⇒ `npm run ci` fails on the named step and the push is refused; present and passing ⇒ both continue |
| D3 | `heartbeat.sh` runs `smash-gate.sh` for smash holds when the heavy slot is free and no train is running | A `smash `-prefixed hold is gated and cleared on green, kept and reported on red; a manual hold is never gated or cleared (test with both kinds); no gate starts while a train runs |
| Rollout | v0.24.0 release + release-tooling sync (#6498); fork-side baselines and check moves | Each fork's next train runs the visual lane against `-pinned` and its adopter check as a named step |

## Implementation record

Each implementing PR records its own phase by a **correction note in this ADR, in
that PR**, under its decision (D1, D2 or D3). The PRs do **not** edit the table
below, so that three sibling PRs editing one table do not conflict.

| Phase | PR | Status |
|---|---|---|
| D1 | PR pending | see the PR's correction note |
| D2 | PR pending | see the PR's correction note |
| D3 | PR pending | see the PR's correction note |

## RFC gate

No wire change. Everything here is host tooling (`scripts/`, the e2e lane, the git
hooks) and never reaches the OpenWOP protocol surface. No RFC is needed.

## Open questions

- **D1, the `-darwin` twins:** kept as a local convenience or retired. Left to the
  implementing PR, recorded there.
- **D1, where the container runs:** on a machine without Docker (or a fork's hosted
  runner), does the visual lane fail, or is it reported as not run and the gate fails
  on that? This ADR says it fails with one message; the implementing PR may refine
  the wording.
- **D2, kicktodo's 2026-12-03 push failure:** whether "0 kicktodo-* features in
  distributions/kicktodo.json" and the CMS-integrity failure were real breakage is
  not yet known. Moving the check into the slot will show it on the next train.
- **D3, a hold with no matching repo checkout on this machine:** report and skip, or
  hand to the machine that owns the repo through the release bus. Default: report
  and skip.

## Decision note — the adopter owns its brand-baseline lock (2026-12-20, release manager session 76)

D1's lock kept the brand-snapshots/ hashes in upstream's
`frontend/react/e2e/pinned-baselines.lock.json` (`brandDarwin`, kicktodo#182). Every
fork had to edit that upstream file, which meant a fifth sync edit and a merge conflict
on each sync (KickTodo `fcee35934`). **Decided:** the brand root's hashes now live in
an adopter-owned `frontend/react/e2e/brand-snapshots/pinned-baselines.lock.json`,
shaped `{ "version": 1, "note": "…", "darwin": { "<spec>-snapshots/<name>": "<sha256 of the -darwin image>" } }`.

- **The directory is adopter-owned.** `frontend/react/e2e/brand-snapshots` joins the
  fork signal (`scripts/lib/fork-signal.mjs`) and `build-whitelabel-zip.sh`
  `ADOPTER_PATHS`, so upstream can never ship it.
- **`--write` in brand mode writes only the brand lock.** It never touches upstream's
  lock, so a fork's older checker still passes.
- **Upstream is unchanged.** It has no brand root, so upstream's lock and checks behave
  exactly as before.
- **No fork reddens on the day this lands.** A fork with no brand lock is still read
  through upstream's `brandDarwin` (and the first D1 cut's `darwin` keying), and
  `--write` moves it.
- **Proof:** `scripts/test-pinned-visual-lane.sh` covers the fork cases, and the
  "fake fork" blocks in `core-shrink-g4-steward-only.test.ts` run the real checker on a
  scratch fork made from upstream-only content.
