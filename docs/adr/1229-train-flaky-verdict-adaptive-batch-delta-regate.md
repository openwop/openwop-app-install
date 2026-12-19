# ADR 1229 — Merge train: a flaky red lands as FLAKY, adaptive batches, delta re-gate

Status: Accepted (2026-12-03, user direction "make all of the fixes" from the CI deep-dive
report, plan items 2, 9 and 10). Implemented by the PR that carries this record; each
behaviour has its own off switch, and `OPENWOP_TRAIN_ADR1229=off` turns all of them off.

Process and gate tooling only: no wire change, no RFC. Stacked on ADR 1228 (#6599), which
already taught the train to absorb docs-only moves of `main`.

Evidence: the report `Local CI gating best practices.md` (plan table, ranks 2, 9 and 10) and
its diagnosis notes (`our_pipeline_diagnosis.md`), both under
`/Users/david/dev/openwop-ci-research/`. The industry sources below are the report's.

## Context

MEASURED 2026-11-26..12-03 on MacBook-Pro-48 (diagnosis §1–§4): 77% of gate runs ended red
(128 of 166), and none of the drain-train reds in the launchd log named a culprit PR. Across
48 Tracegate red packets, 27 failing files were `unexplained-pass-alone`, and all 12 triage
verdicts of the week were `flake`. The most expensive single case: on 2026-12-03 an eight-PR
drain train went "RED twice on tests that pass alone (adr1192-analytics-parquet,
destructive-lane-census) … NOT A PR, left open" after five hours in the heavy slot, landing
nothing. The gate had already re-run each failing file alone and seen it pass, and then kept
the train red.

Three train behaviours make that worse:

1. **A red the gate proved was load still blocks every PR in it** (rank 2). Meta retries a
   failing test once on the same revision and keeps the build green on a pass, recording it as
   flaky; GitHub's targeted retries cut flaky red builds from ~1 in 11 to ~1 in 200; Develocity
   offers `failOnPassedAfterRetry` so a flaky pass is never a plain pass; Uber and Trunk exempt
   critical tests from it; Vitest 4.1's `retry.condition` retries only timeout-class failures so
   a wrong value still fails.
2. **Batch size is fixed by the caller** (rank 9). A batch of n is green with probability
   (1−p)^n: about 66% at n=8 and 44% at n=16 for p=5%. Mergify suggests 5–10 under 2%
   failure, 3–5 at 2–5%; Shopify runs 8; Zuul's window grows by one on success and halves on
   failure. Bisection gates BOTH halves before acting (tracegate-ci 720b219), which costs a
   gate that the whole train's red already paid for when the left half is green.
3. **A moved `main` costs a full re-gate** (rank 10). On Pro-4, v33 and v38 "both gated green
   and could not land because main moved mid-gate". ADR 1228 handles docs-only moves; any
   other move rebuilds and re-gates the whole tree. Uber's SubmitQueue and the report's own
   recommendation: re-run only what the new commits' footprints touch, on the merged tree.

The safety properties the user set (BRIEF-common) bound all three: no untested tree is
merged; a full run happens at least daily and keeps its random audit; critical areas (auth,
tenant data and erasure, payments/Stripe, migrations, secrets/BYOK) never pass on a retry; a
genuine Tracegate prediction error still suspends selection; nothing freezes `main`.

## Decision

### D1. A flaky red lands as GREEN-WITH-FLAKY, after one re-gate of the same tree

On a red gate, `merge-train.sh` classes the red (`scripts/lib/train-flaky.mjs classify`) from
the gate's own Tracegate red packets, read through the CLI (`tracegate.mjs red list` /
`red show`), and re-runs each failing file alone on the train tree (the existing `isolate`).

Each failing file gets a **kind** from its failure text:

| kind | matches | flaky? |
|---|---|---|
| `assertion` | `AssertionError`, `expected … to be/equal/…`, `Expected:`/`Received:` diffs, `toBe`/`toEqual`… | never; it wins over anything else in the text |
| `timeout` | `Test/Hook timed out in Nms`, vitest's `Error: STACK_TRACE_ERROR` timeout stack, `ETIMEDOUT`, `TimeoutError`, `Timeout waiting for worker` | yes |
| `load` | `EADDRINUSE`, `EMFILE`, `ENOMEM`, `ECONNRESET`…, a dead or unstartable worker, heap OOM, `*BusyError`, "maximum number of … queries" | yes |
| `unknown` | anything else, or no text | no |

and a **critical** flag, when ANY of: its path matches the critical-area words (auth, sign-in,
session, orgs/users, tenant, erasure, delete/cascade, consent, retention, RLS, billing, Stripe,
payment, refund, commerce, migration, secret, BYOK, KMS, redact, credential…; they lean wide on
purpose: a false positive costs one landing, a false negative lets a critical test pass on a
retry); it is on the explicit list `CRITICAL_FILES` (today `destructive-lane-census.test.ts`,
which derives every erasure lane and proves each consults the legal hold); or a `src/` file in
its failure's stack matches the review lane's risk rules for those areas
(`scripts/lib/risk-rules.mjs`, the one list ADR 1169 F4 already uses).

> **CORRECTED 2026-12-03 (review lane, blocked at `0acead629b`).** The critical flag above
> was decided by NAME, and that does not work. A timeout's stack never reaches `src/`, so the
> stack check found nothing, and about 175 security tests have names the words miss. The
> reviewer showed `criticalArea()` returning null, with `failureKind()` = timeout, for
> `kb-cross-org-isolation.test.ts` and `service-account-jwt.test.ts`: both could have landed
> FLAKY. **A test is now critical by what it LOADS.** Its newest Tracegate footprint's loaded
> modules (transitive) are run through the `risk-rules.mjs` source areas: auth,
> erasure-tenant, payments, migration, secrets, and **egress**, which was added here. Its
> direct relative imports are checked the same way, and so is any `src/` file on its stack.
> **No footprint, or an unreadable one, counts as critical**, because the test cannot be
> shown safe. The path words, `CRITICAL_FILES` and #6610's name regex still apply first. The
> logic is copied from #6610's `scripts/lib/quarantine.mjs` `criticalReason` (workstream C, PR #6610); see
> Q6. Witness: `kb-cross-org-isolation.test.ts` and a renamed copy that loads `storage/` are
> both classed critical, and neither is retried or recorded FLAKY.
>
> > **CORRECTED AGAIN 2026-12-03 (review lane, blocked at `457a60cb2e`): "no footprint ⇒
> > critical" made a flaky landing impossible.** A red gate's `tracegate.mjs report` drops the
> > footprints of every failed file (`dropFps`), so by the time the train classifies, each
> > failing file has none. Every red then stopped as NOT A PR, which is worse than before this
> > ADR. The fixture hid it, because it gave the failing file a footprint and never dropped it.
> > Three changes:
> >
> > 1. A minimal, additive hook in `scripts/tracegate.mjs` (#6610's file, so it is kept to one
> >    function): `dropFps` first saves what the newest footprint LOADED to
> >    `<ledger>/dropped-loaded/<lane>/<sha>.json.gz`. It saves the module list itself, because
> >    `blobs/` is a cache. Nothing inside tracegate.mjs reads that record.
> > 2. The train classifies from the live footprint, or else from that saved record if it is
> >    under 14 days old. If neither exists, it takes the **pre-1229 path** (`unknown`: one
> >    identical re-gate) rather than a critical stop. Such a file is still never FLAKY.
> > 3. Direct imports are read from the train's own checkout (`--src "$TRAIN"`), not the main
> >    checkout.
> >
> > The fixture now drives the real `tracegate.mjs report` on every fake red, so a failing
> > file's footprint is dropped exactly as after a real red.
>
> > **CORRECTED A THIRD TIME 2026-12-03 (review lane, blocked at `f3ce26303b`): the saved
> > list comes from an older tree.** Suppose a PR edits a module the test already loads so
> > that it now imports critical source. The old list still reads as non-critical. So the
> > train classifies against its own diff (`--diff-base "$BASE_OID"`, giving `BASE_OID..TRAIN`)
> > and refuses FLAKY, taking the `unknown` path (one identical re-gate), when any of these
> > holds:
> >
> > - the diff touches any critical source area under `risk-rules.mjs`;
> > - the diff changes any module in the failing test's loaded list;
> > - the diff cannot be read.
> >
> > Witness: fixture PRs that edit a loaded module, or touch `storage/`, are never FLAKY.
>
> > **CORRECTED A FOURTH TIME 2026-12-04 (review lane, blocked at `1648e250ee`): the diff
> > started at the wrong commit.** `BASE_OID..TRAIN` cannot see a change that landed on main
> > between the footprint's own commit and `BASE_OID`. The reviewer found 37 of 400 sampled
> > live footprints dated 10-15 to 11-05, and the kept record checked only its DROP age.
> > Suppose a helper the test loads started reaching auth in that window. A timeout in that
> > test would land GREEN-WITH-FLAKY. A footprint (live or kept) may now clear a test only
> > when all of these hold (`footprintStale`):
> >
> > - it was recorded under 72 h ago, Tracegate's own reuse bound;
> > - its `commit` is in the train checkout and is an ancestor of `BASE_OID`;
> > - nothing it loaded, nor the test file itself, changed from that commit to `TRAIN`.
> >
> > Otherwise the red takes the `unknown` path, one identical re-gate. A caller that asks for
> > a diff check without a base ref also gets `unknown`. Witnesses: main changes a loaded
> > module before the train is built; a footprint at a commit the train lacks; one recorded
> > over 72 h ago. None of them lands FLAKY.
>
> > **CORRECTED A FIFTH TIME 2026-12-11 (measured on `batch/core-shrink-w0`, tree
> > `6ebb20f0bdd9`): "it loads a critical-area file" fired on files that hold no
> > behaviour.** Two consecutive close gates stopped as `critical` on frontend reds whose
> > failing files all passed alone. Most reasons read `it loads
> > frontend/react/src/auth/i18n/en.ts`: almost every frontend test loads the auth (and
> > byok) translation catalogs through i18next, and `risk-rules.mjs` puts all of
> > `frontend/react/src/auth/` in the auth area. One more read `its path matches the
> > payments words` for `bundleBudgetHashNoise.test.ts`: the bare `bundle` word (meant for
> > ADR 0419 paid feature bundles) matched a JS build-bundle budget test. The rule is
> > **narrowed, not weakened**: a critical red is still never retried, and a wrong-value
> > assertion is still never retried.
> >
> > - A loaded or imported module is **inert** and cannot make a test critical when it is a
> >   translation catalog (a locale-tag file directly under `i18n/` or `locales/`, or under
> >   `i18n/<tag>/`, `.ts` or `.json`; `i18n/index.ts` and other code there are not
> >   catalogs), a `.d.ts`, or a module whose text in the train checkout is only types,
> >   interfaces, type-only imports/exports and `export const NAME = <one literal>`. A
> >   module the checkout cannot read is not inert.
> > - The payments word `bundle` no longer matches `bundled`, `bundler`, `bundle-budget`,
> >   `-size`, `-hash`, `-split`, `-stats`, or a `certification-bundle`. Paid-bundle test
> >   paths (`bundle-gating-invariant`, `BundleShopPage`, `adr0892-bundle-purchase-…`) still
> >   match.
> > - Real code in the same directories still makes a test critical:
> >   `auth/backendSession.ts`, `auth/finalizeSession.ts`, `auth/session.ts`,
> >   `byok/lib/byokClient.ts`, `features/billing/stripeApi.ts`. Of the 362 critical-area
> >   source files at `0fb4bee350`, exactly the 8 auth and byok catalogs become inert.
> >
> > What this does NOT clear: a frontend test that transitively loads real auth code (most
> > often `auth/backendSession.ts` through the API client, or `auth/finalizeSession.ts` via
> > the feature definitions, as `collabTypes.test.ts` does) is still critical, and so are
> > path-word hits like `TabSession.…` (`session`). Whether a TRANSITIVE load of the
> > session store should count is a separate decision, not taken here. A frontend red that
> > is no longer critical takes the `unknown` path (one identical re-gate), since only
> > backend files can move to the serial lane. Witness: `scripts/test-merge-train-flaky.sh`;
> > reverting the narrowing reddens the new not-critical cases.

The red as a whole is then:

- **flaky**: every file is `timeout` or `load`, none is critical, every one is a backend file,
  none failed its packet's solo re-run, and every one passes the train's own `isolate`. The
  train re-gates **the same tree** once, with those files added to `ci.sh`'s one-worker serial
  lane (`OPENWOP_CI_EXTRA_SERIAL_LIST`, the ADR-less 2026-12-02 serial lane for
  `load-sensitive-tests.txt`). A green re-gate lands, recorded as **FLAKY**, never as a plain
  pass: a row per file in `<git-common-dir>/train-flaky.tsv` (outcome `FLAKY`, train id, PRs,
  tree, file, kind, packets), `tracegate.mjs triage --verdict flake` for files that were misses
  (the triage log only takes misses), an escalate-only `red annotate … --escalate false` note
  on each packet, a `flaky-landed` event and a `GREEN-WITH-FLAKY` result on the release bus. A
  red re-gate stops the train as NOT A PR.
- **critical**: passes alone but a file is critical. **No re-gate, no landing**: the train
  stops as NOT A PR at once and says which file and why. (Before this ADR such a red was
  re-gated identically and could land on that retry. This tightens that.)
- **assertion**: handled as the PRs' red (verdict, then bisect or blame). Never re-run as a
  flake.
- **real**: a file fails alone. Verdict, then bisect, as before.
- **unknown** (passes alone, but not provably timing or load; or a frontend file, which has no
  serial lane): the older path, unchanged: one identical re-gate, then NOT A PR.
- **none** (no packet names a file): see D2's retry.

**Why it does not land on the red gate itself**, as the plan's wording ("land the train
green") suggests: `ci.sh` stops at its first red lane, so on a backend-vitest red the payload
ratchet, conformance, the frontend lane, the date-bomb sweep and e2e never ran on that tree.
Landing it would merge a tree that was never fully tested. The re-gate is the cheapest way to
run every lane; it was already being spent (the older path re-gated identically and then
stopped), so the 12-03 class of train costs the same number of gates and lands instead. Under
it, every test file ran green on the exact landed tree in one gate; the flaky ones on one
worker after the parallel run, which is where the 12-02 serial lane already runs four files.

Off: `OPENWOP_TRAIN_FLAKY=off` (the classifier is skipped; reds take the older path).

> **CORRECTED 2026-12-03 (review lane): the FLAKY verdict survives a rebuild.** Before this
> fix, when `main` moved after a green flaky re-gate, the train was rebuilt and the flaky
> evidence was lost (`FLAKY_TREE` ≠ `TRAIN_TREE`), so the train landed as a plain GREEN. The
> verdict is now carried (`FLAKY_CARRIED`). The rebuilt tree must pass its own gate before it
> merges. It then lands GREEN-WITH-FLAKY, and the record names both trees: the bus event
> carries `tree` (where the flakiness was seen) and `landedTree`.

### D2. Adaptive batches, a retry before bisecting, one-sided bisection

**Window.** `scripts/lib/train-window.mjs` keeps a batch window in
`<git-common-dir>/train-window.json`, written only under the train lock: start 5, +1 after a
batch that merged every PR it gated (a FLAKY landing counts), halved after a batch that named a
culprit, floor 2, cap 8 (`OPENWOP_TRAIN_WINDOW_START/_MIN/_MAX`). A NOT-A-PR or do-not-bisect
stop, a conflict or a moved main changes nothing: they say nothing about the PRs. When a train
is given more PRs than the window, it gates them as consecutive batches in one invocation, in
order, each built on the main the previous batch left. A stop (verdict or NOT A PR) leaves the
later batches ungated and open; a batch that no longer merges onto the new main is reported
and left open. `--no-merge`, `--dry-run` and `--gate-ref` never batch. Off:
`OPENWOP_TRAIN_ADAPTIVE=off`.

> The plan says "start around 4–6, cap near 8" and the report's table says "start at 6, cap
> at 10". 5 and 8 follow the brief; both are environment knobs, and Q2 asks for the measured
> per-PR red rate to set them.

**Retry once before bisecting.** A red that no packet attributes to a test file (a static
check, a build, an exit-137 death) is re-gated once on the same tree before it is bisected
(after the Tracegate verdict, which may still stop it). A red with a file that fails alone, or
a wrong-value assertion, is not retried: re-running a deterministic red only repeats it, and
the "never retried" rule covers assertions. Off: `OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off`.

**One-sided bisection.** The left half is gated first. If it is green it merges (with the
usual tree check), and the right half is rebuilt on the new main. When that rebuilt tree's hash
equals the tree the whole train just gated red, it IS that tree: it is red without another
gate, and it is bisected (or, alone, named) from there. Any difference (main moved, an
allocation came out differently) gates it normally. If the left half is red, the right half is
gated too before acting on either, exactly as before, so Tracegate's sibling rule (two halves
with no PR in common red on the same files = environment) still sees both. This is applied
only to reds already judged the PRs' (real, assertion, or unattributed after its retry), so the
inference rests on a deterministic red. Off: `OPENWOP_TRAIN_ONE_SIDED=off`.

### D3. Delta re-gate when main moves by more than docs

When the merge step finds `main` moved and ADR 1228's docs check cannot absorb it, the train
is rebuilt on the new main as before, and the re-gate is still a full `npm run ci` **on that
exact merged tree**. But when `scripts/lib/train-delta.mjs decide --old <green gated commit>
--new <rebuilt commit>` allows it, a vitest lane runs under `OPENWOP_TRACEGATE_<LANE>=enforce`:
Tracegate selects only the files whose footprints the difference touches, plus its random
audit, against the footprints the green gate recorded minutes earlier. Statics, typechecks,
builds, conformance and e2e run whole as always. The final tree check is unchanged: what lands
is the tree the delta gated.

It refuses (a normal re-gate, i.e. Tracegate's own mode, full in shadow) when:

- `OPENWOP_TRAIN_DELTA_REGATE=off`, the previous gate was not local, or the remote gate is on;
- the caller already set `OPENWOP_TRACEGATE`, `OPENWOP_TRACEGATE_BACKEND` or
  `OPENWOP_TRACEGATE_FRONTEND` (*corrected 2026-12-03, review lane*: the delta overrode an
  explicit mode before this). The shell also saves and restores the caller's values around the
  one delta gate rather than unsetting them;
- a changed path is one footprints cannot see, or that changes how every test runs:
  `package*.json`, lockfiles, `.npmrc`, the Node pin, vitest/vite/tsconfig/eslint/playwright
  configs, test setup and support dirs, `scripts/`, `.github/`, `Dockerfile`, `hyvemind.json`,
  `schemas/`, `conformance-fixtures/`, `packs/`, `examples/`, `.env*`;

and per lane, that lane keeps its own mode when:

- its last complete full run is 24 h old or more (Tracegate's daily backstop must run full;
  forcing enforce would skip it);
- it has an **uncleared prediction error** in the last 14 days: a `hole` (triage or escalation,
  the latest verdict for its file and head) or a miss nobody triaged. The gate's recheck
  triages a miss that passes alone as `flake` at once, so an untriaged miss failed or timed
  out alone, and nothing shows it is not a hole.

It reads the ledger's `full-`, `misses-`, `triage-` and `escalations-*.tsv` read-only and
calls nothing inside `tracegate.mjs`.

> CLAUDE.md says "never set `enforce` to make a gate faster — that skips the evidence the entry
> bar exists to collect". The delta is the one sanctioned exception (plan item 10), bounded so
> that it collects nothing less than auto would have: it follows a green full-mode gate of
> the same PRs that recorded its observation, it never skips the daily full run, and it never
> overrides a suspension. The only part of the entry bar it does not wait for is the warm-up
> count of observations and days, which both lanes passed weeks ago. MEASURED today: the
> backend lane has six untriaged misses from 2026-11-27, so its delta stays off until they are
> triaged or age out on 2026-12-11; that is the intended effect, and plan item 3 (another
> workstream) is where it gets resolved.

## Safety properties, checked

| Property | How it holds |
|---|---|
| No untested tree is merged | A FLAKY landing follows a green FULL gate of the exact tree (every lane; the flaky files in the serial lane). An inferred-red half is never merged, only blamed or bisected. A delta re-gate is a full `npm run ci` on the exact merged tree; `merge_train`'s tree check is unchanged. |
| A full run at least daily, with its audit | The delta never forces a lane whose last full run is ≥ 24 h old; under enforce Tracegate keeps its 5–20% audit. |
| Critical areas never pass on a retry | A critical file stops the train with no re-gate (stricter than before). |
| A wrong value is never retried as flaky | `assertion` wins over every other marker and goes to verdict/bisect. |
| A hole still suspends selection | The delta refuses a lane with a hole or an untriaged miss in 14 days. Nothing here writes a `hole` or lowers one; the FLAKY note on a packet is escalate-only with `--escalate false`. |
| Never freeze main | Nothing here holds, locks or refuses anyone else's merge. |

## Alternatives weighed

- **Land on the first red when every file passes alone** (the plan's literal wording). Rejected:
  `ci.sh` stops at the first red lane, so the tree's later lanes never ran. Making `ci.sh`
  continue past a red vitest lane is a larger change to the gate and would still leave the
  flaky files unrun on the landed tree.
- **Exclude the flaky files from the re-gate** instead of moving them to the serial lane.
  Rejected: the landed tree would then have files that never passed in a gate, only alone.
- **Use Vitest's `retry` with a timeout `condition`.** Not available in the pinned vitest, and
  it would retry inside the same contended worker. The train-level re-gate on one worker is the
  stronger evidence. Revisit with item 11 (machine-written quarantine).
- **Batch size from the caller only** (status quo). The drain passes 8–13 PRs; the window gives
  the train its own memory of how red batches are.
- **Gate both halves always** (status quo). Costs one gate per bisect level whenever the left
  half is green; the tree-hash identity makes the inference exact, not probabilistic.
- **Delta by running `vitest related` or a hand-built file list.** Rejected: Tracegate's
  footprints (functions, modules, files read) are stricter than static imports, and running the
  real gate keeps every non-vitest lane.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | D1 classifier + FLAKY re-gate + records; `ci.sh` extra serial list | `scripts/lib/train-flaky.mjs`, `scripts/merge-train.sh`, `scripts/ci.sh` |
| P2 | D2 window, batches, retry-before-bisect, one-sided bisection | `scripts/lib/train-window.mjs`, `scripts/merge-train.sh` |
| P3 | D3 delta decision and re-gate | `scripts/lib/train-delta.mjs`, `scripts/merge-train.sh` |
| P4 | Self-test registered in the gate's self-tests | `scripts/test-merge-train-flaky.sh`, `scripts/ci.sh` |

All four ship in one PR. Phase → commit table to be filled at merge.

## Open questions

- **Q1.** Is `destructive-lane-census.test.ts` critical? Recorded as yes (it guards erasure).
  Consequence: the 12-03 train (census + analytics-parquet) would now stop at once as NOT A PR
  (one gate, no re-gate), not land. If the user says a timeout in a static census is not an
  erasure risk, drop it from `CRITICAL_FILES` and that class of train lands FLAKY.
- **Q2.** Window bounds 5/2/8: set from the brief; revisit once `train-flaky.tsv` and the
  window history give the real per-PR red rate (the report's closing point).
- **Q3.** Should an untriaged miss block the delta (today: yes, as the entry bar does)? Plan
  item 3 may change what Tracegate itself counts; the delta should follow it.
- **Q4.** Frontend flaky files have no serial lane, so they keep the older path. A frontend
  serial lane would extend D1 to them.
- **Q5.** `train-flaky.tsv` is the store a machine-written quarantine (plan item 11) would read.
- **Q6.** Two copies of one rule: `train-flaky.mjs` `criticalArea` and #6610's
  `quarantine.mjs` `criticalReason` (workstream C, PR #6610) both decide "critical" from the footprint, and
  both treat a missing footprint as critical. Once both have landed, converge them on ONE
  helper (for example `scripts/lib/critical-tests.mjs`) so the train and the quarantine cannot
  disagree. Until then, a change to one must be copied to the other.
