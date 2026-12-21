# ADR 1241 — Distribution-scoped build and gate: a white-label app tests only the pieces it ships

Status: Accepted (2026-12-10, the user via openwop-app-76) — the user accepted
every recommendation; see "Decisions (2026-12-10)". No phase is implemented
yet. Execution is tracked in the core-shrink program tracker
(`.git/release-runbooks/core-shrink-program.md`).

Proposed to correct ADR 0366 Decision point 5 ("every distribution build runs
the identical full gate suite"). Depends on ADR 0630 (the reachability
invariant) and composes with ADR 0880/0918 (Tracegate) and ADR 1237
(Proofline). Touches no part of the OpenWOP wire (§D8).

Input: the core review of all 56 core features (2026-12-10, measured on
`origin/main` @ `52770b36ae`): `.git/probes/core-review/SYNTHESIS.md` and the
four group reports beside it (A identity/platform, B chat/AI, C content/work,
D shell/ops). They are probe artifacts in the git common dir, not committed
files. This ADR folds in the synthesis's systemic decisions and cites its
numbers; the per-feature verdicts and tables stay in the synthesis.

## Context

The user's goal, in the user's words: *"If a white-label app hasn't opted to use
an upstream feature, that feature and all of its tests should not be included in
the build and deploy. A LEGO instruction book requires 150 pieces out of your
100,000+ collection: only test the 150 pieces and ignore the rest."*

ADR 0366 already does half of this. A distribution manifest
(`distributions/<name>.json`) resolves to an included feature set, and the
esbuild `onLoad` hook (`backend/typescript/scripts/build.mjs`) and the vite
`load()` hook (`frontend/react/vite.config.ts`) substitute a filtered registry,
so excluded feature packages tree-shake out of both shipped artifacts. What does
NOT follow the manifest today:

- **Tests.** `backend/typescript/vitest.config.ts` includes
  `test/**/*.test.ts` + `src/**/*.test.ts` unconditionally, and
  `scripts/ci.sh` reads `OPENWOP_DISTRIBUTION` only to decide the frontend
  budget build's host-only mode. Every fork runs every upstream test.
- **Typecheck.** `backend/typescript/tsconfig.json` includes `src/**/*`,
  `test/**/*`; the frontend `tsconfig.json` includes all of `src/`.
- **Source.** Every fork carries every feature package (MyndHyve's
  `myndhyve/upstream.json` records a 4,668-file carry).
- **ADR 0366 Decision point 5** made this a rule: "every distribution build
  runs the identical full gate suite … A slim build is exactly as verified as
  the full one."

Point 5 was the right call when it was written: nothing proved that an
excluded feature was actually absent from the artifact, so skipping its tests
would have been skipping tests of code that might still ship. ADR 0630 then
showed that precondition was false in practice (`App.tsx` lazy-imported ten
feature dirs past the registry; `--check` was green throughout). The same
precondition decides this ADR: **a test may be skipped for a distribution only
when the code it covers is provably absent from that distribution's shipped
artifacts.**

### The motivating measurement

KickTodo's merge-train gate (reported by the coordinator, 2026-12-10) ran
**3,636 backend test files in ≈58 min**. 176 of them are KickTodo's own
(`test/kicktodo`, `test/adopter`); the rest are inherited from openwop-app.
Tracegate reused **0**: the lockfile changed (invalidating 3,364 files), 240
files had no footprint, 32 were opaque. The same full-suite cost hits every
fork (KickTodo, CasaVoga, DeckTalk, MyndHyve, Book AI), and it is worst exactly
on the gates where Tracegate cannot help, because a lockfile bump invalidates
every footprint. Distribution scope does not depend on footprint freshness: an
excluded feature's tests are out of scope whatever the lockfile did. (The
lockfile half is being attacked separately: PR #6709, ADR 1237 P3b, replaces
the whole-lockfile hash with a per-test package key so upstream proofs can be
reused in adopter repos. The two compose.)

### What the forks actually exclude (MEASURED 2026-12-10, read-only)

Each fork's own `scripts/gen-distribution.mjs` `generate(name, {write:false})`
was called on its own committed manifest; excluded dirs are the registry
imports the generated source drops. Feature-dir counts are the fork's own tree
(openwop-app: 131 backend / 101 frontend feature dirs, `core[]` = 56; forks
carry 130 / 101 and a 55-entry core from their older pins).

| Distribution | Manifest mode | Backend dirs excluded | Frontend dirs excluded |
|---|---|---|---|
| KickTodo | include (5 bundles + 5 features) | 39 / 130 | 33 / 101 |
| CasaVoga | exclude (13 ids) | 10 / 130 | 10 / 101 |
| DeckTalk | include (0 bundles + 7 features) | 60 / 130 | 55 / 101 |
| MyndHyve | **exclude `[]` — ships everything** | 0 | 0 |
| Book AI | **exclude `[]` — ships everything** | 0 | 0 |
| core-only (scratch manifest, not committed) | include, nothing | 64 / 131 (77 ids) | 59 / 101 |

So the user's "10 of 100+" picture is not today's reality for any fork:
KickTodo includes 91 backend feature dirs, CasaVoga 120, DeckTalk 70, and
MyndHyve and Book AI include all of them. Two consequences: (1) the saving this
ADR can deliver is bounded by what each fork's manifest actually excludes, and
(2) the largest lever after this ADR is the manifests themselves and the size
of `core` (§D6), not the gate machinery.

### How many tests would leave scope (MEASURED, static + footprint, no test run)

Method, all read-only. **Static:** every backend/frontend test file in this
tree was attributed to the feature dirs it imports by relative specifier
(`from`, `import()`, `vi.mock()`), plus its own location under
`src/features/<dir>/`; a file with no feature import fell back to a
filename-prefix match (`crm-*.test.ts` → `crm`). **Footprint veto:** the newest
Tracegate footprint per file (`.git/tracegate/fp/<lane>/…`, `keys` = executed
functions per file) was read; functions executed by ≥ 20% of all test files
were treated as start-up/registration and ignored; a file whose remaining
executed functions touch any INCLUDED non-core feature dir was kept. **Always
run** by name: `ratchet|census|conformance|steward|tenant|isolation|security`.
A file is out of scope only if every attributed feature is excluded, it is not
always-run, it HAS a footprint, and the veto does not fire. Durations are the
footprints' recorded `durationMs`; per-file vitest wall time is dominated by
import, not by `durationMs` (ADR 0880: 5,734 s importing vs 1,953 s running), so
**file share is the better proxy for gate time** and both are shown.

Measured over this tree's upstream test files (3,473 backend, 1,368 frontend)
against each fork's own manifest and the upstream ledger (3,381 backend files
with a footprint). "Static ceiling" = files whose every attributed feature is
excluded, before the veto; "out of scope" = after always-run, no-footprint and
veto.

| Distribution | Lane | Static ceiling | Vetoed by footprint | **Out of scope** | Share of files | Share of recorded test ms |
|---|---|---|---|---|---|---|
| KickTodo | backend | 232 | 88 | **140** | 4.0% | 1.5% |
| KickTodo | frontend | 165 | 3 | **157** | 11.5% | 11.6% |
| CasaVoga | backend | 54 | 27 | **27** | 0.8% | 0.3% |
| CasaVoga | frontend | 42 | 1 | **41** | 3.0% | 2.6% |
| DeckTalk | backend | 424 | 180 | **241** | 6.9% | 3.0% |
| DeckTalk | frontend | 282 | 22 | **256** | 18.7% | 23.8% |
| MyndHyve, Book AI | both | 0 | — | **0** | 0% | 0% |
| core-only (scratch) | backend | 479 | 200 | **272** | 7.8% | 3.2% |
| core-only (scratch) | frontend | 324 | 22 | **294** | 21.5% | 26.9% |

Of the backend files, ~1,115 executed no feature function past start-up and
~1,480–1,600 import no feature module at all (they import `src/host/`,
`src/routes/`, storage, the engine). That is the core and cross-cutting suite,
and it runs for every distribution by design.

Read honestly: under its current manifest **KickTodo would run roughly 3,500
of its 3,636 backend files** (3,636 − 140; the static ceiling is 3,636 − 232 ≈
3,400). That is a ~4–6% cut of the backend lane, on the order of **2–4 minutes
of the 58** if wall time scales with file count, plus ~11% of the frontend
lane. **This is far short of "only test the 150 pieces", and the ADR says so
plainly:** even a core-only distribution, the smallest any fork could build,
puts only 8% (ceiling 14%) of backend files out of scope. Three facts explain
it:

1. **The forks include most of the catalog** (KickTodo 91 of 130 backend
   dirs; MyndHyve and Book AI all of them).
2. **Core is 56 features**, and core tests always run.
3. **Most backend tests are whole-app tests**: they boot every registered
   feature and test core seams through them. They are not "a piece's" tests,
   so attribution cannot remove them; only a slimmer start-up (§D3's slim
   registry, ADR 1237's start-up split) makes them cheaper.

### What the core review adds (SYNTHESIS.md §1, §2, §4)

The core review found the reason the numbers above are so small, and it is
not only the manifests:

- **Core host code is not closed over core.** `index.ts`, `host/` and
  `routes/` statically import **29 non-core feature packages**: 9 in runtime
  paths and 20 in demo seeds and `appMigrations`. The sharpest case is
  `model-router`, imported by the one chat loop
  (`host/conversationToolLoop.ts:57-58`, also `conversationExchange.ts:34-36`
  and `exchange/dispatchTurn.ts:15-16`) although ADR 0820 §8.2 moved it out of
  core as a toggle. Core feature packages add 19 backend and 34 frontend
  core→non-core edges on top. **So even an empty distribution compiles about
  30 bundled features today.** Toggle placement is not build scope.
- **Today's boundary gate is frontend-only and passes every import OF a core
  feature unflagged** (`check-feature-import-boundary.mjs`: core is "counted,
  not flagged"; it scans `FE_SRC` only). The backend import-closure check is
  PR #6704 (ADR 1106 P3, open; its own ADR is not on `main` yet): it scans every backend
  importer and lands with 444 allowlisted sites (27 guarded, 417 backlog).
- **UI lives outside the registry**: `App.tsx` public routes, the
  `chrome/features.tsx` direct mounts (`settings/*` superadmin pages, operations,
  prompts, developer-keys, walkthroughs), `src/orgs`, `src/prompts`,
  `src/taskDeck`, `src/intentLedger`, `src/walkthroughs`,
  `src/conversationTools`, `chat/tabDeck`, and the agent-workspace and profile
  tabs. None of it can be excluded by a manifest.
- **The DSAR eraser manifest is distribution-blind at RUNTIME, not only in
  tests.** `host/subjectErasure.ts:231-242` computes missing erasers against
  the static `expectedSubjectErasers()`, and `:405-408` counts them as failed.
  A distribution that excludes an eraser-registering feature would report
  every DSAR as partially failed (`"<id> (never registered)"`).
- About 2,327 test files (1,647 backend `test/`, 655 frontend) import no
  `features/<id>/` path; many boot the full `createApp()`. Static attribution
  cannot scope them (synthesis D-x). That matches the ~1,480–1,600 backend
  files this ADR found unattributed.

The footprint veto is coarse today. It treats functions executed by ≥ 20% of
files as start-up, which leaves cross-feature hooks that run during a request
looking like real use, so some of the 88–200 vetoes are probably false. ADR
1237's start-up split is the right instrument. Until it lands, the veto errs
toward running, which is the safe direction.

There is a second, unmeasured saving that the counts above do not capture:
under the slim registry each remaining test file imports fewer modules at
start-up (an excluded feature's routes, stores and packs never load), and
import is most of a backend test file's cost. That is measured in P2, not
claimed here.

## Decision

**Exclusion is absence, and absence is proven on the artifact; once it is
proven for a feature in a distribution, that feature's tests, typecheck and
(optionally) source leave that distribution's gate.** The steward's own gate on
openwop-app keeps running everything.

### D1 — Soundness first: finish ADR 0630 and prove absence on the artifact

No test leaves scope until the artifact check below is green for that
distribution. Order is load-bearing: skipping tests of code that still ships is
strictly worse than today.

1. **Finish ADR 0630 layer 1** — P1b (frontend feature→feature closure), P1c
   (`site`, `settings-shell` registry ids), P1d (`docs`, `podcasts`, `twin`
   `FrontendFeature` entries), P1e (the allowlist backlog: 26 entries in
   `scripts/feature-import-boundary.allowlist.json` today). An allowlisted
   import of feature X from outside the registry makes X **non-excludable for
   test scope** in every distribution until the entry is gone, even where the
   build excludes it.
2. **ADR 0630 P2, decided here: an INPUT-based artifact check, not a symbol
   grep.** ADR 0630's open question was what "identifiable symbols" means. The
   bundlers already answer it exactly: esbuild's `metafile.inputs` lists every
   source module in the backend bundle, and rollup's module graph (or the
   emitted sourcemaps' `sources`, which ADR 0366 P1b already used to catch the
   frontend leak) lists every module in `dist/`. The check: for distribution D,
   no input path under `src/features/<dir>/` for any `<dir>` D excludes. It is
   exact, minifier-proof, and needs no per-feature symbol manifest.
   `npm run ci:distribution` emits a per-distribution **absence record**
   (`{distribution, commit, excludedProven[]}`) — the only input the test
   scope (D3) may trust.
3. A feature excluded by the manifest but not in `excludedProven` stays in
   test scope and the gate prints why (named allowlist entry, or the input path
   that leaked).
4. **A backend import-boundary gate, and imports OF core features checked
   too** (synthesis D-ii, D-vi). One import-closure gate covers both layers,
   host code and features: for every committed distribution, no module that
   ships may statically import a package the distribution excludes. It builds
   on #6704's backend scanner (`scripts/lib/distribution-import-closure.mjs`)
   rather than adding a second one, and extends the frontend layer so a core
   feature's imports of non-core packages are flagged, not "counted". It
   lands red with a shrink-only allowlist seeded from today's edges (the 29
   host→non-core targets, the 19 + 34 core-feature→non-core pairs, the
   existing frontend entries); its size is this phase's metric. Host code
   reaches features only through IoC seams that are total when empty (the
   `toolResultTransform` / `entitlementSeam` shape). The first seams, in the
   synthesis's Wave 0: a conversation model-resolver seam so `model-router`
   stops compiling into every build; an artifact/document projection seam;
   per-feature `seeders` and `migrations` contributions in place of the host
   demo seeds and `appMigrations` imports; daemons started by their features,
   not `index.ts`. Every feature→feature import must be backed by a declared
   `dependsOn`, which makes `dependsOn` derived and drift-checked. Registry
   coupling the import graph cannot see (artifact type ids, chain ids, tool
   ids; the BI `interactive.chart` case) gets a declared
   `requiresArtifactTypes` / `requiresChains` list, checked the same way.
5. **Every UI reachable only through a registry contribution** (synthesis
   D-iii). New `FrontendFeature` slots — `publicRoutes`, `globalOverlays`,
   `chatHeaderActions`, `adminPages` (the `settings/*` superadmin pages),
   `profileTabs`, `agentWorkspaceTabs` — plus finishing `dashboardTiles`
   (29 tiles owned by 22 non-core features) and a `LockedState` upsell slot.
   The registry-outside homes listed in Context migrate into `features/`. No
   UI dir outside `features/` for a non-core id. This subsumes ADR 0630 P1c,
   P1d and P1e.

   > **NOTE 2026-12-13 (S8, PR #6741): a moved tile's copy moves with it.** A
   > tile body under `features/<x>/tiles/` reads `useTranslation('<x>')`, its
   > own feature's namespace, and its strings live in `features/<x>/i18n/`
   > in all four locales. It never reads `useTranslation('dashboard')`. The
   > `dashboard` catalog is lazy (ADR 0490), so a tile that borrowed it would
   > rely on the dashboard page having loaded it first, which is exactly the
   > cross-feature borrow `i18n/__tests__/namespaceSplit.test.ts` forbids
   > (merge train T4b went red on 28 such borrows). Keeping the copy with the
   > feature is also the point of S8: a distribution that drops `<x>` drops
   > its tile copy too. The shared `tileError` line is duplicated into each
   > owner catalog rather than exempted. Only the tile's `labelKey` and
   > `descriptionKey` stay in `dashboard`, because the dashboard itself
   > renders them (no `i18nNamespace`).
6. **Prerequisite: a distribution-aware DSAR eraser set** (synthesis D-vii,
   W0.3). The expected eraser and exporter set becomes the host set plus the
   erasers declared by the features a distribution composes (the ADR 1031
   `hostContributions.subjectErasers` shape, extended to first-party
   features), and the boot-pin test runs per distribution. This is **G3** in
   the core-shrink program (PR #6731), which fixes
   `missingSubjectErasers`; this ADR depends on it and does not duplicate it.
   Once a feature has shipped, its eraser and exporter keep shipping after the
   feature is dropped (Decision Q5, D7). Until G3 merges, no distribution may exclude an
   eraser-registering feature with confidence that DSARs stay honest — which
   is a live compliance question for today's `kicktodo` and `no-sales`
   builds, not only a future one (synthesis open question 1).

### D2 — Test ownership is derived, never hand-declared

Weighed:

| Option | For | Against | Verdict |
|---|---|---|---|
| Path convention (`test/features/<id>/…`) | Obvious, greppable | Backend tests are flat: 3,368 of 3,386 files sit directly in `test/`. A ~3,400-file move, and a path still says nothing about what a test imports | Rejected as the source; kept as a hint for new tests |
| Explicit tag (`// @feature crm` or a central map) | Intent is visible | Hand-kept lists rot (the allowlist and CARRIED-list history in this repo); an untagged or stale-tagged test silently leaves scope | Rejected, except the one tag below |
| Static import attribution | Deterministic, computable in a fresh fork with no ledger, conservative by construction | Misses indirect coverage (a test that boots the app and calls `/crm/...` over HTTP imports no CRM module) | **Primary** |
| Tracegate footprints | Observed: what the test actually executed | Needs a recorded footprint (240 KickTodo files had none); start-up executes every feature's registration, so it must be split from post-start-up work (ADR 1237's start-up split) | **Veto**, never a reason to skip on its own |

**Decision:** a test file's features = its static attribution (relative
imports into `src/features/<dir>/`, its own location, then filename prefix).
It leaves distribution D's scope only if **all** of:

- it attributes to at least one feature, and every attributed feature is in D's
  `excludedProven` (D1);
- it is not **always-run** (below);
- it has a footprint at a commit no older than Tracegate's 72 h reuse window,
  and that footprint executed no post-start-up function in a feature D
  INCLUDES (the veto — this is the guard for "a test that covers included code
  but lives under an excluded feature dir", and for the reverse, a test filed
  under an included name that really exercises excluded code, which simply
  keeps running);
- it is not a test of a feature D's adopter code depends on (ADR 1031 adopter
  `dependsOn` closure), checked by the same closure `gen-distribution` uses.

Anything unattributed, unfootprinted, or contradicted runs. **Every ambiguity
resolves to "run".**

**Footprints become an attribution SOURCE once start-up is split out**
(synthesis D-x). The ~2,300 statically unattributed files are the floor a slim
build runs regardless, and static analysis cannot shrink it. When ADR 1237's
start-up split is live (footprints separate start-up from post-start-up
work), a file with no static attribution may be attributed from its
post-start-up executed functions, under the same "every attributed feature
excluded" rule and the same shadow bar. Until then footprints only veto. The
two sources compose: static is deterministic and works in a fork with no
ledger; footprints reach the whole-app tests static cannot. Whole-app
(`createApp()`-booting) tests run against the distribution's composed
registry (D3), which is what makes their footprints mean "this distribution".

**Always-run** (core and cross-cutting): everything under `test/steward/`,
`test/proofline/`, `test/setup/`; files matching
`ratchet|census|conformance|tenant|isolation|security`; the gate's own script
self-tests; and any file carrying the ONE permitted tag,
`// openwop-test-scope: always`, for a cross-cutting test whose name does not
say so. The always-run rule set lives in one file the attribution script reads,
with a ratchet test pinning it.

> **Correction (2026-12-10, Decision Q7):** the user chose an **explicit
> `@always-run` marker plus a census**, not a filename regex. Always-run =
> the fixed directories above (`test/steward/`, `test/proofline/`,
> `test/setup/`, the gate's script self-tests) plus every file carrying the
> `@always-run` marker. A census test counts the marked files and fails on an
> unmarked file whose name matches the old `ratchet|census|conformance|
> tenant|isolation|security` pattern until it is either marked or recorded as
> a single feature's test, so the regex becomes the census's input, not the
> rule. The `// openwop-test-scope: always` spelling above is superseded by
> `@always-run`.

### D3 — The distribution-scoped gate composes with Tracegate; it does not duplicate it

Two independent filters, applied in order:

1. **Scope** (this ADR): which files CAN matter for this distribution —
   included features ∪ core ∪ always-run ∪ unattributed. Independent of the
   diff and of footprint freshness, so it holds on a lockfile-bump gate.
2. **Selection** (Tracegate / Proofline): which in-scope files a change can
   affect. Unchanged; it simply never considers out-of-scope files.

`scripts/ci.sh` resolves the distribution from the repo's declared build
(`OPENWOP_DISTRIBUTION`, defaulting in a fork to the manifest its deploy
builds), runs `scripts/distribution-test-scope.mjs --dist <name> --lane
<backend|frontend>` to get the out-of-scope list, and passes it as a vitest
**exclude** list — never as an include list, because an empty include list runs
the whole suite. The gate log prints one line per lane:
`distribution-scope (<lane>, <dist>): N of M files out of scope (P proven
absent, A always-run kept, V vetoed)`.

**Tests run against the shipped registry.** Under a named distribution, vitest
gets the same registry substitution the two builds use (a vitest plugin reusing
`generate(name, {write:false})`), so the in-scope suite tests the composition
that ships. Today a fork's tests pass against the FULL registry and the slim
build that deploys is never exercised; a core test that implicitly depends on
an excluded feature registering a hook would stay green and fail in
production. Running against the slim registry turns that into a red in the
fork's gate, which is where it belongs.

**Shadow first, like Tracegate.** P2 lands in shadow: the gate runs everything,
also runs the out-of-scope files under the slim registry, and records any
out-of-scope file that fails there. A failure means attribution or soundness is
wrong (the test reached code the distribution should not have), and it is
treated as a P0 bug in this mechanism, never a flake. Enforce switches on per
distribution after the bar the user set (Decision Q3: ≥ 10 clean shadow gates over ≥ 7 days).

### D4 — Typecheck follows the distribution

`gen-distribution` also writes a gitignored `tsconfig.distribution.json` per
lane: `include` = non-feature `src/`, core and included feature dirs, and the
in-scope tests; excluded feature dirs are not listed. Because `tsc` follows
imports regardless of `include`, the check is run with `--listFiles` and fails
if any file under an excluded feature dir appears — a second, cheap, static
proof of D1 that needs no build. The frontend `npm run build` already
tree-shakes; only its `tsc --noEmit` step switches config. No project
references: they would require restructuring 131 feature dirs into composite
projects for a gain the generated config gets for free.

### D5 — Fork source scope is opt-in and comes last

Options:

- **(a) Full source, scoped gate (default).** Forks keep carrying every feature;
  D1–D4 decide what is built and tested. Zero change to upgrades, CARRIED blob
  pinning, or the install bundle.
- **(b) Per-distribution export.** `scripts/build-whitelabel-zip.sh
  --distribution <name>` omits excluded feature dirs (backend + frontend) and
  the test files the scope script marks out of scope. Smaller fork trees and no
  inherited dead code, at a price: CARRIED / MODIFIED lists must learn that an
  absent path is "not carried" rather than "deleted"; re-including a feature
  later means re-syncing its dir (and its migrations' history, §D7); and an
  adopter feature that later grows a dependency on an excluded feature fails
  the closure gate at sync time instead of at build time.
- **(c) git sparse-checkout.** Rejected: invisible in the tree, easy to defeat
  with one `git checkout`, and it does not change what the fork's gate globs.

**Decision:** (a) is the default and is all P0–P3 need. (b) is P4, opt-in per
fork, and only for an include-mode manifest whose absence record is green. The
public white-label install bundle (`openwop-app-install`) stays FULL: it is the
generic product a new adopter composes from, not anyone's distribution.

### D6 — Core membership: reachability, not toggle absence

A feature is core only if every app built on openwop-app needs it to **boot,
authenticate, isolate tenants, run chat and workflows, stay secure and
compliant (erasure, export, audit), and deploy**. A feature that only some
products use belongs in a bundle or standalone. **No steward-only feature is
core** (ADR 0630 P3's tier gate; `manual-tests` first).

**Proposed mechanism (synthesis D-i; user decision U1, amends ADR 1106
D3.1):** core = the set reachable from the boot and entry graph, NOT "has no
toggle". Today's rule (`gen-distribution.mjs`: an ungated backend feature is
boot substrate) is false for at least 13 current core ids, which lost their
toggles for UX reasons, not because boot needs them. `--check` computes R =
the transitive static-import closure of the backend entry (`index.ts`,
`registerAllRoutes`, executor, middleware) and the frontend entry (`main.tsx`,
`App.tsx`, `chrome/*`), excluding the registries. Every package R touches must
be core or reached only through a listed guarded site; every core id must be
in R or justified (a lock-set id such as `navigation-settings`). Two axes
separate: **build scope** (reachability plus import closure) and **runtime
switch** (a toggle). A toggle stays mandatory only to SELL a feature
(bundle-ids-are-toggle-ids) or switch it off in a live deployment.

Corollaries folded in from the synthesis:

- **Sub-toggles are paywalls, not build cuts** (D-v): "a sub-toggle strips
  nothing". A build-scope split must be a package split (the substrate half
  moves to `host/`, the product half keeps the id).
- **Fork `core[]` lists are derived, not copied** (D-iv): all four forks'
  copies already lack `data-health`. A sync check fails on divergence.
  *(Corrected by Decision Q18: forks carry only a delta over upstream core,
  not a derived copy.)*
- **Non-sellable groupings** (`sellable: false`, U7) for operator-console and
  monetization, exempt from pricing and bundle-ids-are-toggle-ids.

> **Implementation note (2026-12-11, core-shrink G1b + G2).** The criterion
> above is now a `gen-distribution --check` gate:
> `scripts/lib/core-reachability.mjs` builds each layer's module graph (#6704's
> AST edge reader; type-only imports erased, dynamic imports counted) and walks
> it from the boot entries (backend `src/index.ts`, frontend `src/main.tsx`),
> never entering the feature registry or adopter code. Two exact, shrink-only
> lists in `scripts/core-reachability.ledger.json` hold today's state:
> - **`coreClosure` (G1b, imports of non-core code by core).** Every non-core
>   package a core-only build compiles, with HOW core first reaches it per layer
>   (`host`, `core-feature`, `transitive`). So a new host import of a package
>   that was only transitive fails too. MEASURED on #6704's head `8e99035f1d`:
>   **44 packages; 32 imported by host code (backend 28, frontend 6), 11 only by
>   core features, 1 only transitively.** The core review counted 29 backend
>   host imports on `52770b36ae`; S7 (#6751) has since moved knowledge-sync's
>   start out of `index.ts`.
> - **`unreachableCore` (G2).** The core ids no boot entry reaches outside the
>   registry: **27 of 56**, each with the reason it stays (SYNTHESIS §6: 9 ids)
>   or the wave that moves it.
>
> `checkBundleCatalog`'s rule "an always-on feature MUST be core" now reads as
> U1 says: an always-on feature may leave core when no boot entry reaches it and
> no sellable bundle holds it (standalone or `sellable: false`). It still may
> not be sold without a toggle. Known limits: `import.meta.glob` (the i18n
> catalogs) and registry coupling by id are not edges. Test:
> `backend/typescript/test/core-reachability.test.ts`.
>
> **CORRECTED 2026-12-11 (#6769 review): the U1 check fails closed.**
>
> As first written, the walk's limits made the check permissive. Because the
> walk misses coupling, "no boot entry reaches it" was enough for any always-on
> feature to leave core. That included `notifications`, which no import
> reaches, yet its registration installs the emitter backend the executor
> needs. The reviewer measured zero errors for `notifications`, `data-health`
> and `access-hub`. On the base they fail.
>
> Each `unreachableCore` entry now carries `disposition: "stays" | "moves"`,
> taken from SYNTHESIS §6: 9 entries stay and 18 move. Only a `moves` entry may
> leave core. A `stays` id, or any id not in the ledger, keeps the original
> "MUST be in core" error, so the walk can only narrow what leaves core, never
> widen it. A `moves` entry may stay listed after its feature leaves core,
> because it is the record that authorised the exit.
>
> (`operations`, `settings`, `developer-tools` and `multi-tab-chat` declare a
> `toggleDefault`. So they are not always-on, and neither the base nor this
> rule ever required them to be core. MEASURED on both.)
>
> Two more limits, not documented before:
> 1. **A feature is recognised only by its `features/<dir>/` folder** (mapped to
>    an id through the registry). Code a feature owns outside that folder is
>    counted as host code. On the frontend that includes `src/orgs`,
>    `src/prompts` and `src/taskDeck`. A file-based feature (`features/x.ts`)
>    is not recognised at all.
> 2. **Each registry is read by one regex.** It matches
>    `import { <camel>Feature } from './<dir>/…'`. An entry written in any other
>    shape is invisible, and so is the feature behind it.
>
> Both limits err toward a smaller graph, which is why the disposition flag,
> not the walk, decides whether a feature may leave core.

**P5's input — quoted from the synthesis (§1, §6, §7):** core can shrink
**from 56 to 25 over three waves** (Wave 1 → 43 clean moves, Wave 2 → 29
splits, Wave 3 → 25 judgment calls; 24 if publishing's SEO half leaves), of
which about 17 are hard substrate and the rest core by entanglement. Test
impact (static, a lower bound): shrinking core takes **about 390 test files
(≈8% of 4,882) out of a slim build's mandatory scope, and up to about 510
including the split halves**. The synthesis's own conclusion matches this
ADR's measurement: the bigger lever is closing host code over core (D1.4) and
footprint attribution of the ~2,300 unattributed files (D2), not the core list
alone. Each move still goes through the `gen-distribution --check` invariants
and the ADR 1106 D3.5 mover rules.

> **IMPLEMENTATION NOTE 2026-12-11 (P5 Wave 1: `tool-output-compaction` →
> `governance`).** `bundles.json` moves the id from `core` to the
> `governance` bundle; the default distribution excludes nothing, so it still
> ships. Its toggle default stays **OFF**: "the stock distribution keeps it"
> (ADR 1106 D3.4) is read as *keeps shipping it, with today's runtime state*,
> because flipping the default would turn compaction on for every tenant.
> - **Backend:** nothing outside the registry imports the package (core seams
>   `toolResultTransform` / `runStartContext` fall back to identity), so no
>   code moved. Mover rules: no routes, so no `authorizeOrgScope`; the
>   run-start decision and the `ctx.features` surface already resolve through
>   `resolveOne`. `SCHEMA_READ_EXEMPT_TOOLS`, `findCompactionMarkerPath` and
>   the `COMPACTION_MARKER_IN_INPUT` refusal stay in host, so the CLAUDE.md
>   compaction invariants hold in every build. `runs/CompactionNotice` stays in
>   core: it renders the host-owned marker format, which replays of runs
>   compacted before an exclusion still carry.
> - **Frontend:** `agents/AgentCompactionPanel` moved to
>   `features/tool-output-compaction/` with its strings (new namespace), and a
>   new `FrontendFeature` entry contributes it through a new ADR 1031 P2 lazy
>   extension, `agentInstructionsPanels`, rendered on the Instructions tab after
>   the host panels. Lazy, not an eager registry field: the eager form put the
>   entry chunk 6 B over its 131 kB budget, and the extension costs the entry one
>   line. `AgentWorkspacePage` no longer imports the panel, so an excluding build
>   drops it. The page and the panel both show it only while the toggle is on
>   **and the plan entitles it** (`useFeatureLocked`): as a sellable bundle
>   feature it can now be plan-locked, and `resolveOne` refuses it at run start.
> - **Deploy order (ADR 0820 §6) — a precondition, not done here.** MEASURED
>   read-only on `openwop-app-backend` 2026-12-11: `governance` is unpriced;
>   `PLAN_FEATURES.free` lists `environments`, `evals`, `model-router` and
>   **not** `tool-output-compaction`; `pro`/`team` hold `bundle:governance`.
>   Shipping this build first would lock the feature for every free-plan tenant
>   that has it on, with no price to buy it. Add `tool-output-compaction` to
>   prod `PLAN_FEATURES.free` (and re-run `check-billing-config.mjs
>   --cloud-run …`) **before** this build deploys.
> - **Replay:** a run stamped with a decision replays with identity on a build
>   that later drops the feature (B-chat-ai §tool-output-compaction). That is
>   the D7 rule: do not drop it from a live deployment that enabled it.

### D7 — Safety: absence cannot be re-enabled, and data outlives code

- **A toggle cannot resurrect an excluded feature.** Exclusion removes the
  registry entry, its toggle default, routes, packs and chunks. A stored
  tenant override for an absent toggle id (from a time the feature shipped)
  must resolve to "unknown feature" and be ignored, never 500 and never show in
  the admin. P1 adds a test pinning that for a slim build. Toggles keep
  governing behaviour of what is present (ADR 0366 point 6, unchanged).
- **Schema.** MEASURED: storage is feature-agnostic — `CREATE TABLE` appears in
  `src/storage/`, `src/host/sql`, `src/host/vector` and exactly one feature dir
  (`app-builder`). An excluded feature's rows lie dormant; boot does not read
  them. This answers ADR 0366's migration open question for the common case;
  P1 pins a boot test over a store seeded with an excluded feature's rows.
- **Erasure and export follow the code, which is a hole in two places.**
  (a) At runtime the expected eraser set is static, so a slim build reports
  every DSAR as partially failed (D1.6; G3, PR #6731). (b) If a
  distribution stops shipping a feature that already holds tenant rows, a
  GDPR erasure will not reach those rows. Rule (synthesis D-vii): "do not
  exclude a feature from a live deployment that has its data" becomes an
  upgrade-time check — excluding a feature whose rows exist must keep its
  eraser or refuse, because a fresh build and a changed build differ here.
  **Decided (Q5):** once a feature has shipped, its eraser and exporter keep
  shipping after the feature is dropped. The build tool enforces this
  against the **last deployed manifest**: a distribution that drops a
  previously deployed feature must still compose that feature's eraser and
  exporter, or generation fails.
- **The steward still runs everything.** On openwop-app the default
  distribution excludes nothing, so its gate is the full suite: every feature
  is tested upstream on every gate, and a fork inherits verified code. Scope
  only removes, in a fork, tests of code that fork provably does not ship.
- **Adopter features are never scoped out by this mechanism.** ADR 1031 adopter
  features are not excludable by manifest (`gen-distribution` refuses), so
  their tests always run in their repo.

### D8 — RFC gate: none needed

Nothing here touches the OpenWOP wire. `/.well-known/openwop` honesty per
distribution is ADR 0366 point 4 and unchanged: a slim build already
advertises only what it includes, and `OPENWOP_REQUIRE_BEHAVIOR=true` stays the
check. Test selection, typecheck scope and source export are host build
concerns.

One honesty gap the core review found sits on that existing surface
(synthesis D-viii): `goals` (`routes/discovery.ts:946`), `agent-deployments`
and CDP data residency are advertised on an env flag alone, so a slim build
with the env set would claim what it does not ship. The fix is host-side and
needs no RFC: discovery facets are contributed by registered features (a
`discoveryFacets` seam), never imported by `discovery.ts`, and a boot check
refuses env-on with the feature absent. It is part of P0, because a
distribution must not advertise what its absence record says is absent.

## Alternatives weighed (beyond those in D2 and D5)

- **Keep ADR 0366 point 5 and rely on Tracegate alone.** Tracegate already
  skips unaffected files, but it reused 0 on the motivating gate because a
  lockfile change invalidates every footprint. Scope is lockfile-independent;
  they solve different halves.
- **Make every feature its own package with its own test command
  (npm workspaces).** The "real" LEGO model, and it would make scope trivial.
  Rejected for now: 131 backend + 101 frontend packages, cross-feature imports
  ADR 0630 is still burning down, and a single esbuild/vite graph that today's
  tree-shaking relies on. D1–D3 get the effect without the restructure; revisit
  if P2's numbers disappoint.
- **Skip tests by manifest alone (no artifact proof).** Rejected: that is
  exactly the state ADR 0630 caught — a manifest that excluded six features
  while the build shipped all of them.
- **Run out-of-scope tests nightly in forks.** Unnecessary once absence is
  proven (the code is not in the artifact), and the steward runs them upstream.
  The shadow phase covers the transition.

## Trade-offs

- **Mixed-coverage tests stay in.** A test that imports one included and one
  excluded feature runs (and, under the slim registry, may need its excluded
  half stubbed or split). Expect a one-off cleanup of such files in each fork's
  P2 shadow.
- **Attribution is conservative, so the cut is smaller than the manifest
  suggests.** The measured static ceiling is several hundred files per
  include-mode fork, not thousands; ~1,100–1,500 backend files attribute to no
  feature and always run. That is the honest price of "every ambiguity runs".
- **A new failure class in forks.** Running against the slim registry will
  surface latent dependencies of included code on excluded features. That is
  the point, but it will make the first P2 gates in each fork redder.

## Phases

| Phase | Scope | Exit | Status |
|---|---|---|---|
| P0 | **Soundness.** (a) **Prerequisite:** the distribution-aware DSAR eraser/exporter set (D1.6; G3, PR #6731) and the Q5 build-tool check. (b) The import-closure gate over both layers incl. imports OF core features and host code (D1.4), on #6704's scanner, red with a shrink-only allowlist. (c) Registry slots for every registry-outside UI home (D1.5; subsumes ADR 0630 P1c–P1e) and P1b. (d) The `discoveryFacets` seam + env/registration boot check (D8). (e) ADR 0630 P2 decided here as the input-based artifact check over the backend esbuild metafile and the frontend module graph/sourcemaps; `ci:distribution` writes the per-distribution absence record. The host IoC seams (model routing, projection, seeders/migrations, daemons) land under the closure allowlist, each shrinking it | Absence record green for every committed manifest; a sabotage witness (re-add one out-of-registry import) reddens it; the closure allowlist's size is the tracked metric | open |
| E0 | **Spike, can run beside P0:** time backend per-file start-up (import) for a sample of in-scope files under the full registry vs KickTodo's and a core-only generated registry. One small targeted run, never the whole suite | A measured start-up delta; decides how much of P2's value is speed vs soundness (see Falsifiability) | open |
| P1 | **Attribution.** `scripts/distribution-test-scope.mjs` (static attribution + always-run rules + footprint veto + adopter closure), `--report` mode printing the table above; tests pinning each verdict incl. the two guard cases; toggle-override and dormant-rows boot tests (D7) | Report reproduces this ADR's numbers on the same commit | open |
| P2 | **Distribution-scoped gate, shadow.** `ci.sh` scope step as a vitest exclude list; vitest registry substitution under a named distribution; shadow runs the out-of-scope set under the slim registry and logs failures | ≥ 10 clean shadow gates over ≥ 7 days per fork (Q3), and a measured per-file import-time change under the slim registry | open |
| P2b | **Enforce**, per distribution, with 10–20% of out-of-scope files still run as an audit and auto-suspend on any miss (Q3) | — | open |
| P3 | **Typecheck scope.** Generated `tsconfig.distribution.json` per lane + the `--listFiles` absence check | Fork tsc time measured before/after | open |
| P4 | **Fork source scope (opt-in).** `build-whitelabel-zip.sh --distribution`; CARRIED/MODIFIED "not carried" semantics; re-include procedure | Book AI first (Q4) upgraded across a release with a sparse tree | open |
| P5 | **Core shrink.** D6's reachability criterion (after U1) and the synthesis's wave plan: Wave 0 seams and gates (shared with P0), Wave 1 → 43, Wave 2 → 29, Wave 3 → 25; derived fork `core[]` with a sync check; `sellable: false` groupings. Each move through `gen-distribution --check` and the ADR 1106 D3.5 mover rules | Core 25 (or 24); ≈390–510 test files leave a slim build's mandatory scope (synthesis §7) | open |

## Open questions (as asked; all answered 2026-12-10 — see "Decisions (2026-12-10)" below)

1. **Should MyndHyve and Book AI write real include-mode manifests?** Both are
   exclude-`[]` today and get nothing from this ADR until they do.
2. **Does KickTodo really need all five bundles** (commerce, crm, content,
   agents, marketing)? Its manifest, not the gate, decides most of its saving.
3. **Enforce bar for P2b**: how many clean shadow gates per fork, and what
   audit share of out-of-scope files keeps running once enforced?
4. **P4 sparse export**: wanted at all, and if so which fork first?
5. **Erasure for features a distribution stops shipping**: pre-drop erasure
   sweep, or a core sweep for rows whose owning feature is absent?
6. **Sequencing, given the modest file-count saving (~4% backend for
   KickTodo):** build P0 (soundness, worth it on its own) and E0 now, and hold
   P1–P2 until E0 and the core review report? Or build P1–P2 for the
   slim-registry correctness gain anyway?
7. **Is the always-run name list right?** In particular whether every file
   matching `tenant|security` truly is cross-cutting, or whether some are a
   single feature's tests that should follow it out of scope.

**From the core review** (SYNTHESIS.md §3, §8; recommendations are the
synthesis's):

8. **U1 — core criterion.** Change "no toggle ⇒ core" to "reachable from the
   boot/entry graph ⇒ core", splitting build scope from runtime switch. Amends
   ADR 1106 D3.1. Recommended: accept. (This ADR's D6 assumes it.)
9. **U2 — memory-auto-extract leaves core together with profile-memory**
   (the consent UI lives there), once the exchange-observer seam exists.
   Conflicts with ADR 1106 group C. Recommended: accept.
10. **U3 — billing (with portability) leaves core** into a non-sellable
    `monetization` grouping, in Wave 2 after its seams. Conflicts with ADR
    1106 group C. Recommended: accept.
11. **U4 — reopen ADR 1106 Q2 for entities and publishing** (kernel and shell
    to `host/`); keep deferring the cms editor split. Recommended: accept for
    entities and publishing.
12. **U5 — is "chat can author workflows" an every-app promise?** If not,
    `workflow-author` (with ambient-work-graph, `builder-pair`,
    `agent-author`) moves to a new `authoring` bundle. Product identity; the
    synthesis recommends moving it.
13. **U6 — proposals leaves core with `authoring`**, only if U5 is accepted
    (conflicts with ADR 1106 Q5).
14. **U7 — allow non-sellable groupings** (`sellable: false`) in
    `bundles.json`. Conflicts with ADR 0820 §1–§3. Recommended: accept.
15. **Consent placement:** standalone plus `dependsOn` from crm, marketing,
    CDP and integrations (closure-enforced friction), or inside
    `customer-data-platform`, or a feature in two bundles?
16. **orgs → email:** seam invite delivery through a host mail port, or
    declare `dependsOn: ['email']` (which drags crm into every teams app)?
17. **Demo seeders:** exclude them from adopter builds entirely (removes 20
    host edges at once) instead of making them registry contributions?
18. **Forks and `core[]`:** carry a derived copy with a sync check, or only an
    adopter delta over upstream?
19. **`multi-tab-chat` vs the fallback `ChatSidebar` shell**, and **kb /
    agent-knowledge / projects** — re-judge after Wave 2 (out of this ADR's
    scope; listed so they are not lost).

## Decisions (2026-12-10)

The user accepted every recommendation (2026-12-10, via openwop-app-76). The
list below is the one recorded in the core-shrink program tracker
(`.git/release-runbooks/core-shrink-program.md`, "User decisions"), verbatim
in substance; the questions above are kept as asked.

- **U1** core = reachable from boot/entry graph (amends ADR 1106 D3.1); toggle
  needed only to sell or to switch off live. *(ADR 1106 D3.1 carries a
  correction note.)*
- **U2** memory-auto-extract leaves with profile-memory (after S1). **U3**
  billing+portability → non-sellable `monetization` (Wave 2). *(ADR 1106 group
  C carries a correction note.)*
- **U4** reopen ADR 1106 Q2 for entities + publishing (host relocation); cms
  editor split stays deferred. *(ADR 1106 Decision 2 and group C carry
  correction notes.)*

  > **Decision note (2026-12-17, user, restated in the Wave 2 brief; implemented by
  > core-shrink W2c):** U4 is applied to **entities**. Its kernel is in
  > `host/contentKernel/` (the system index and sweep since #6735; the entities and
  > taxonomy services, the kernel adapter and the attribution eraser since W2c),
  > and the product half (routes, UI, chat tools, node pack) leaves core for the
  > `content` bundle. publishing's half of U4 is not part of W2c; the cms editor
  > split stays deferred. Details: "Implementation note — P5 Wave 2 (W2c)" below.
- **U5** workflow-author (+ambient, builder-pair, agent-author) → `authoring`
  bundle; default distribution keeps it. **U6** proposals with authoring.
  *(ADR 1106 Decision 5 / Q5 carries a correction note.)*
- **U7** allow `sellable: false` groupings in bundles.json. *(ADR 0820 §1–§3
  carries a correction note.)*
- **Q1** Book AI writes an include manifest first; MyndHyve later. **Q2**
  KickTodo: measure 30 d route traffic before trimming bundles.
- **Q3** enforce after ≥ 10 clean shadow gates over ≥ 7 days, 10–20% audit,
  auto-suspend on miss. *(P2/P2b exits below.)*
- **Q4** sparse fork export last, Book AI first. **Q5** once shipped, a
  feature's eraser + exporter keep shipping after it is dropped (build-tool
  check vs last deployed manifest). *(D7.)*
- **Q6** P0 + E0 now; hold P1–P2 until E0. **Q7** explicit `@always-run`
  marker + census, not a name regex. *(D2 correction.)*
- **Q15** consent standalone + `dependsOn` from crm/marketing/cdp/integrations;
  the core consent port DENIES non-essential purposes by default.
- **Q16** host mail port for org invites. **Q17** per-feature seeders via
  registry. **Q18** forks carry only a delta over upstream core. **Q19**
  re-judge after Wave 2.

Two of these change text above, recorded here rather than by rewriting it:

- **Q5** settles D7's second erasure hole: once a feature has shipped, its
  eraser and exporter keep shipping after the feature is dropped, and the
  build tool enforces it against the last deployed manifest (not against the
  previous commit's manifest, which can differ from what is live).

  > **ADDENDUM 2026-12-11 — Q5 is built (the P0(a) "Q5 build-tool check").**
  > It had to land before S4 (#6745 via #6784): moving the territories seeder
  > into its feature took the last territories module out of slim bundles, so
  > 19 no-sales and 6 slim-proof erasers went from `missing` (a DSAR failure) to
  > `excluded` (success). That is right for a distribution that never shipped
  > those features. For one that did and later dropped them, a DSAR would
  > report success while old rows remained.
  >
  > **S4 landed 2026-12-17 (#6745), after Q5.** `subject-eraser-build-exclusions`
  > now pins slim-proof's live reachability hazard on commerce
  > (`commerce/telemetry.ts`), and asserts that territories is excludable there.
  > Judging by the registering module only still turns it red.
  >
  > - **The record: "last deployed manifest" became "every feature ever
  >   deployed".** Nothing recorded a deployed feature set.
  >   `build-meta/` and `/build-info.json` stamp a commit. The deploy ledger
  >   (`scripts/lib/deploy-ledger.mjs`, ADR 1169) records commits in one clone's
  >   git common dir, which the Docker builder, another machine and a fork's CI
  >   cannot read. So each distribution gets a committed, append-only ledger
  >   `distributions/deployed/<name>.json` beside its manifest. It lists every
  >   backend feature id the distribution has composed in a deployed build, with
  >   a log of what each recording added. Q5 checks against the union of all
  >   deploys, not only the last one: a feature dropped two deploys ago still
  >   holds rows. It is a subdirectory, not the `<name>.deployed.json` sibling
  >   first proposed, because four tools read every `distributions/*.json` as a
  >   manifest.
  > - **It is written in a reviewed commit, and the deploy step verifies it.**
  >   `node scripts/gen-distribution.mjs --record <name>` unions the composed
  >   set in. `generate()` refuses to build a ledgered distribution that
  >   composes a feature the ledger does not record. `deploy.sh` runs
  >   `--deploy-check` before any build: a distribution that excludes anything
  >   and has no ledger is refused. So the ledger is a superset of what
  >   production ran. A deploy that wrote an uncommitted file would not be read
  >   by the next build.
  > - **Retention is eraser-only.** For each ledger feature the manifest now
  >   excludes, every file under `src/features/<dir>/` that calls
  >   `registerSubjectEraser`, `registerSubjectExporter` or
  >   `declareSubjectExportExempt` must be reached from
  >   `src/features/<dir>/subjectData.ts`, which exports `registerSubjectData()`.
  >   The reach is followed through relative imports inside the directory and
  >   never through `feature.ts`. The generated registry imports that module and
  >   calls it. No routes, toggle or UI of the feature ship. Generation **fails**
  >   if the module is missing or does not reach a registering file. Today that
  >   includes every feature that registers inside `feature.ts` (dealers,
  >   commerce and others), which must move its registration into a module
  >   before a ledgered distribution may drop it. territories has its module now.
  > - **The DSAR counts it present.** A retained eraser's module is bundled, so
  >   bundle reachability (ADR 0586 D6) never lists it as excludable. It
  >   registers, so `eraseSubject` runs it and does not report it `excluded`.
  >   `scripts/build.mjs` also refuses to build if a retained eraser measures
  >   excludable.
  > - **Fail-closed.** An unreadable or malformed ledger fails `generate`,
  >   `--check` and `--deploy-check`. So does a ledger on a `proofOnly` manifest,
  >   or one naming a feature no registry registers (deleting the feature
  >   deleted its eraser). `--check` also refuses an id removed relative to
  >   `OPENWOP_LEDGER_BASE_REF` (default `origin/main`). If git cannot resolve
  >   that ref, it prints a note and skips only that comparison.
  > - **No history means nothing to retain.** slim-proof (`proofOnly`) and a
  >   distribution that has never deployed have no ledger. The default
  >   distribution excludes nothing, so every eraser already ships. No ledger is
  >   committed upstream today: none of openwop-app's excluding manifests is
  >   deployed. Its backend image builds `default`.
  > - **Forks.** A fork that deploys an excluding manifest needs a ledger before
  >   its next deploy. If it has deployed before, the ledger must also list
  >   every backend feature any earlier deploy composed. `--record` sees only
  >   the current composition.
  >
  > > **CORRECTED 2026-12-12 (review-lane block on #6787 at `1ca41bf286`).** The
  > > first version recorded and gated the MANIFEST's backend composition. The
  > > image `deploy.sh` ships is built by `gcloud run deploy --source .`, and the
  > > Dockerfile sets no `OPENWOP_DISTRIBUTION`, so `build.mjs` builds `default`
  > > and every image ships every backend feature, in every repo. The ledger
  > > would have under-recorded what production ran, and CasaVoga's, KickTodo's
  > > and MyndHyve's next deploy after a sync would have been refused over a
  > > frontend-only slim. Corrected, by the coordinator's decision:
  > >
  > > - **Gate and record what the backend image builds.**
  > >   `backendBuildDistribution()` reads it from the Dockerfile. No mention
  > >   means `default`. `ENV`/`ARG OPENWOP_DISTRIBUTION=<v>` or an inline
  > >   assignment means `<v>`. Anything unreadable (an `ARG` with no default,
  > >   two values, no Dockerfile) means unknown, which is treated as slimmed:
  > >   fail-closed.
  > >   - A `default` image makes `--deploy-check` a no-op (the manifest and any
  > >     ledger must still parse).
  > >   - The shipped-feature rules bind only a slimmed backend:
  > >     `generate({ backend: true })`, which `build.mjs` requests with
  > >     `--backend`, and `--check` for the distribution the image builds.
  > >   - A frontend-only slim has no erasers to retain.
  > >   - `--record` records the set the image builds, which is every backend
  > >     feature while it builds `default`.
  > > - **Bootstrap.** `--record <name> --add <id>,…` appends features an
  > >   earlier deploy shipped as their own log entry, keeping
  > >   `features == union(log[].added)`. An unregistered id is refused.
  > > - **Eraser-only means no routes.** A retained `subjectData.ts` closure
  > >   fails generation if it reaches the feature's `feature.ts` or any routes
  > >   module. A routes module is matched by name (`routes.ts`, `*Routes.ts`,
  > >   under a `routes/` directory) or by a value import of
  > >   `routes/registerAllRoutes` or `features/featureRoute`. The check covers
  > >   files inside the directory and the modules they import directly.
  > > - **Affected forks:** CasaVoga, KickTodo and, probably, MyndHyve are
  > >   affected only once their backend image is slimmed. While their images
  > >   build `default`, nothing changes for them.
  >
  > Tests: `backend/typescript/test/q5-shipped-eraser-retention.test.ts`. It
  > covers a feature shipped then excluded (the eraser module is bundled, the
  > routes are not, and at runtime the eraser runs and is not reported
  > `excluded`), a feature never shipped, retention with no entry (dealers),
  > and unreadable, malformed, unrecorded, deleted-feature and proofOnly
  > ledgers. It also covers the deploy check and append-only.
- **Q15 corrects the synthesis.** SYNTHESIS.md §5 S10 lists the host
  `consentSeam` as **permissive** when consent is absent. The user's decision
  is the opposite: the core consent port **denies non-essential purposes by
  default**, so a distribution without the consent feature processes only
  essential purposes rather than silently treating every purpose as granted.
  Any S10 PR that moves `consentSeam` to host implements deny-by-default.
- **Q18 corrects D6's corollary** "fork `core[]` lists are derived, not
  copied": forks carry **only a delta over upstream core** (an adopter
  addition, ADR 1031 seam), not a derived copy; the G5 sync check verifies the
  delta, and the `data-health` drift class disappears with the copy.

  > **Implementation note (2026-12-11, core-shrink G5).** Two files, and
  > upstream may track neither one (`build-whitelabel-zip.sh` refuses both):
  > - `distributions/upstream-core.json` is the released core.
  >   `scripts/lib/stamp-upstream-core.mjs` stamps it into the white-label
  >   bundle, so every fork that syncs a release holds it.
  > - `distributions/core-delta.json` (`{ add: { <id>: <why> } }`) is the
  >   adopter's own file. It may only add: upstream code imports core features
  >   unguarded, so removing one would ship calls into an absent package. A
  >   delta id must be registered and standalone (not upstream core, not in a
  >   bundle), have a reason, and keep core dependsOn-closed.
  >
  > `gen-distribution --check` fails when `bundles.json` core differs from the
  > stamp. Effective core (upstream core plus the delta) is what include-mode
  > manifests never exclude. MEASURED 2026-12-11, read-only: the five forks'
  > `core[]` all lack `data-health`, but none of them registers a `data-health`
  > feature. They are on pins that predate it, so this was not drift. CasaVoga's
  > `bundles.json` is byte-identical to its pin's. No fork edits its core today,
  > so the check catches the next edit rather than an existing one. A fork synced
  > before G5 has no stamp and is not checked until its next sync.
  >
  > > **CORRECTED 2026-12-11 (#6770 review): three defects in the note above.**
  > > 1. **It broke the release.** `publish-install-repo.sh` unzips the bundle
  > >    into openwop-app-install and runs `git add -A`, which made the stamp a
  > >    tracked file there. That repo's `publish-release.yml` rebuilds the zip
  > >    with this same script, which refused a tracked stamp, so the next release
  > >    could not publish. Now the stamp is produced once, in openwop-app. Where
  > >    a stamp is tracked (the mirror), the rebuild verifies it against that
  > >    commit's `bundles.json` and keeps it byte for byte, so its `commit`
  > >    still names openwop-app's release commit. A round-trip test covers this
  > >    (build, unzip into a mirror, `git add`, rebuild).
  > > 2. **It failed open.** A missing stamp read as "this is upstream", so a
  > >    fork that deleted it passed. A fork could also edit the stamp and
  > >    `bundles.json` together. Two fixes:
  > >    - **Fork signal.** `scripts/lib/fork-signal.mjs` decides "this is a
  > >      fork" from paths upstream never has: the ADR 1031/1048 adopter paths,
  > >      `core-delta.json`, or a `<dir>/upstream.json` with a
  > >      `distributionCommit`. In a fork, a missing stamp fails. An edited
  > >      stamp fails too, because `coreSha256` covers the sorted core.
  > >    - **Pin check.** Where the fork has a pin, core must equal the core
  > >      committed AT the pinned commit, and the stamp must equal the stamp
  > >      there. Editing both files in the fork's tree does not change history.
  > >      A pin whose commit is missing from the clone fails.
  > >
  > >    MEASURED: CasaVoga, Book AI and MyndHyve each have their pin in their
  > >    history. DeckTalk records `officialInstallCommit`, which is not in its
  > >    history, so it is not read as a pin. DeckTalk and KickTodo rely on the
  > >    stamp and its digest.
  > > 3. **It read the working tree.** The stamp now reads
  > >    `git show <archived commit>:distributions/bundles.json` (and
  > >    `package.json`), so a dirty tree cannot stamp a core the zip does not
  > >    carry.
  > >
  > > Limit: a fork that removes every signal path reads as upstream. Each of
  > > those paths is load-bearing for the fork's own code.

### Phase and wave map (execution lives in the tracker)

Status of each item is kept in `.git/release-runbooks/core-shrink-program.md`,
not here; this table only maps the ADR's phases to the program's waves.

| ADR 1241 phase | Program items (SYNTHESIS.md §5 ids) | Gate before starting | Decision |
|---|---|---|---|
| P0 soundness | G3 (eraser set, PR #6731) · D4/G1 #6704 (backend closure scanner) · G1b (imports-OF-core gate) · G2 (reachability criterion) · G4 (steward-only mark) · G5 (fork core-delta check) · S3/S5/S6 (model-resolver, projection, `discoveryFacets`) · S4 (seeders/migrations) · S7 (feature-owned daemons) · S8 (FE registry slots, tiles, `LockedState`) · the artifact absence record | — (now) | Q6, U1, Q5, Q17, Q18 |
| E0 spike | per-file start-up timing under slim registries | — (now, beside P0) | Q6 |
| P1 attribution | `distribution-test-scope.mjs`, `@always-run` census | E0 result | Q6, Q7 |
| P2 / P2b gate | shadow, then enforce | P1; ≥ 10 clean shadow gates over ≥ 7 days; 10–20% audit; auto-suspend on miss | Q3 |
| P3 typecheck | `tsconfig.distribution.json` + `--listFiles` | P2 | — |
| P4 fork source | sparse export, Book AI first | last | Q4, Q1 |
| P5 Wave 1 (56 → 43) | clean moves | each move's prerequisites MERGED | U1, U5/U6 for authoring later |
| P5 Wave 2 (43 → 29) | splits (S1, S2, S9, S10 relocations first) | Wave 0 seams merged | U2, U3, U4, Q15, Q16 |
| P5 Wave 3 (29 → 25) | authoring, proposals, channels, publishing-SEO | Wave 2 | U5, U6, U4; Q19 re-judge |

> **Wave 1 record — orgs leaves core (2026-12-11).** Prerequisites S8
> `publicRoutes` (#6739) and G3 (#6731) were merged.
> - **Q16, the mail port.** `host/orgMailPort.ts` has two calls: the org's
>   sender address, and a transactional transport opened through the acting
>   user's connection. The `email` feature fills it when `emailService.ts`
>   loads. `features/orgs` no longer imports `features/email`.
> - **When `email` is absent,** the port reports no sender. That is what a
>   build with `email` reports for an org with no sender set: a non-echoed
>   invite gets `422 undeliverable / no_sender` and keeps no row.
> - **Why not `dependsOn: ['email']`.** It would pull the crm bundle into
>   every app that wants invitations.
> - **Standalone for now, not a `collaboration` bundle (correction to
>   SYNTHESIS.md §5).** A bundle in `bundles.json` is sellable, and a sellable
>   feature is paywalled under a narrowed plan. MEASURED 2026-12-11: the live
>   demo sets `OPENWOP_BILLING_PLAN_FEATURES` with an explicit `free` list,
>   and that list does not name `orgs`. Putting `orgs` in a sellable bundle
>   would therefore take invitations away from every free-plan workspace.
>   That is the ADR 1106 D3.5 §6 deploy-order hazard. A standalone feature is
>   never paywalled, so live behaviour stays identical. Once U7 (`sellable:
>   false`) lands, or once the user prices `collaboration` and `free` lists
>   `orgs` first, moving `orgs` into a bundle is a one-line follow-up.
> - **Frontend.** The invite UI moved from `src/orgs` to `features/orgs`
>   (`FrontendFeature` `orgs`). `/invitations/accept` is now one of its
>   `publicRoutes`. The members-panel section is an `orgMemberSections` lazy
>   extension, which `orgs/MembersPanel` reads. The core org admin UI stays
>   in `src/orgs`.
> - **Authorization is unchanged.** The routes and surface still call
>   `assertOrgScope` with the active tenant (`tenantOf(req)`; the surface
>   uses the run's tenant), and `resolveOne('orgs')` is untouched.
> - **Effect on other distributions.** The default distribution
>   (`exclude: []`) is unaffected. An include-mode manifest, such as
>   `no-sales` or an adopter's, now leaves `orgs` out unless it lists it.

## Falsifiability

If any file this mechanism marks out of scope for a distribution fails when run
under that distribution's slim registry in shadow, attribution or soundness is
wrong and enforcement must not start (or must switch back off). If the absence
record is ever green while the distribution's built artifact contains a module
under an excluded feature dir, the P0 check is wrong — its sabotage witness
exists so that is tested on every run.

On the saving: this ADR predicts that file-count scoping saves KickTodo ~4–6%
of its backend lane under today's manifest. Every fork measured is already
above 85% in scope, so **file scoping alone is not the lever**. The E0 spike
decides whether the slim registry's import-time saving is. If E0 shows less
than ~15% per-file start-up saving, P1–P2 are justified mainly by soundness
(testing the composition that ships), not speed. In that case, the next
speed work is the manifests, core (Decisions Q1–Q2, P5) and ADR 1237. Re-run
/architect with E0's number before building P3–P4.

## Implementation note — P5 Wave 1: chat-autotitle → `chat-extras` (2026-12-11)

The first Wave 1 move. Prerequisite S1 (`registerExchangeObserver`, #6754) had
already cut the only host import (`host/exchange/persistExchange.ts`), and the
feature already had a default-on toggle, so the move is catalog-only plus the
U7 mechanism it needed:

- `distributions/bundles.json`: `chat-autotitle` leaves `core` (56 → 55) for a
  new `chat-extras` grouping (`group: ai-work`). The rest of the synthesis's
  chat-extras members (conversation-search, the chat-export product half,
  prompts, profile-memory, memory-auto-extract) join in Wave 2.
- **Sellability: `chat-extras` is `sellable: false`. This deviates from
  SYNTHESIS §6, which lists chat-extras as "new, sellable", and the deviation is
  measured, not a preference.** Production narrows the free plan:
  `OPENWOP_BILLING_PLAN_FEATURES.free` on `openwop-app-backend` (read with
  `gcloud run services describe`, 2026-12-11) is an explicit list that does not
  name `chat-autotitle`. In a sellable bundle the id would become
  entitlement-gated, so every free-tier tenant would lose auto-titling with no
  price to buy it back. That is the ADR 0820 §6 / ADR 1106 D3.5 deploy-order
  hazard, and it would break "the default distribution behaves identically".
  The core audit's point also holds: a per-user preference is not something a
  workspace buys. Making chat-extras sellable later is a pricing decision with
  its own deploy order (list the ids on `free` first), not a build-scope one.
- **U7 is implemented here, because this is its first user.** A bundle with
  `"sellable": false` is a build-scope grouping only:
  - `host/featureBundles.ts` returns it under `groupings`, never `bundles`, so
    `isSellableBundleFeature`, `knownBundleIds`, `bundleOfFeature`, prices,
    plans, the store and the paywall never see it. Its features stay ungated
    exactly as they were in core, and the marketplace projection lists them as
    standalone (selectable in the composer, never a store card);
  - `gen-distribution` reads the file directly, so an include manifest selects
    the grouping like any bundle; `--check` refuses any `sellable` value other
    than `false`;
  - `check-billing-config` mirrors the host: a price, plan `bundle:` entry,
    trial or standalone entry that names a non-sellable grouping is an ERROR.
- **Build scope (U1).** No module outside `features/chat-autotitle/` and the
  registry imports the package (pinned by a source scan), so a distribution
  that does not select `chat-extras` drops it from the generated registry (the
  committed `no-sales` proof manifest now does). The default distribution
  generates nothing, so the stock build is byte-identical.
- **ADR 1106 D3 / D3.5 mover rules:** toggle `chat-autotitle`, default on, not
  retired (D3.1). When off or absent, the observer is unregistered or refuses
  through `resolveOne`, and the frontend follow (`useTurnTransport`) reads
  `useFeatureAccess`, whose unknown-id fallback is disabled (D3.2/D3.3). Stock
  distribution keeps it (D3.4). No routes, so no `authorizeOrgScope` change;
  the §6 deploy order does not apply because the grouping is never priced.
- **Import-closure lists.** #6704's D4 allowlist
  (`scripts/distribution-import-closure.allowlist.json`, on `main` since the
  core-shrink-w0 batch, #6780) has no `chat-autotitle` site, so its count does
  not move. S1 had already removed the only host edge before #6704's first
  inventory, and the feature was core and not in `auditCore`, so no site was
  ever listed under its name. Now that it is excludable, `--check` confirms no
  new site either. The list that shrinks is G1b's `unreachableCore`
  ledger (#6769, still open), which records `chat-autotitle` as
  `disposition: moves`. Whichever of this change and #6769 lands second drops
  that entry (27 → 26) in its own diff.

Proof: `backend/typescript/test/core-shrink-w1-chat-autotitle.test.ts` and a new
case in `check-billing-config.test.ts`.

## Implementation note — P5 Wave 1 (W1c): task-deck → `agents` (2026-12-16)

ADR 1106 Q5 moved task-deck into group B; SYNTHESIS.md §5 lists the move as
`task-deck → agents ← S8, §8.2`. Core shrinks by one. One PR, two commits, built
on #6795 (goals → `agents`), because both edit the same lines of
`bundles.json`, `seedCoverage.ts` and the import-closure allowlist; it merges
after #6795.

- **The prerequisite S8 left open: a chat-header slot (commit 1).** #6741 merged
  the dashboard-tile half of S8 and listed `chatHeaderActions` as a Wave 1
  follow-up. `chat/ChatHeader.tsx` imported `../taskDeck/TaskDeckPanel.js`
  directly and rendered the button unconditionally, so a build without
  task-deck would still ship it, and with the toggle OFF it would open onto a
  404. The new `chatHeaderActions` lazy extension (`FeatureLazyExtensions`, read
  by `featureChatHeaderActions()`) is rendered by
  `chat/ChatHeaderFeatureActions.tsx`, which shows an action only while its
  feature is visible and not plan-locked, each in its own `<Suspense>`. Lazy,
  not an eager registry field, for the entry-chunk budget: the module that
  reads it (`featureExtensions.ts`) already loads with the chat surface
  (`useTurnTransport` imports it), so the slot adds no module to the entry.
- **The move (commit 2).**
  - **Frontend:** `src/taskDeck/` moved to `features/task-deck/` (namespace
    `taskDeck` → `task-deck`, now a lazy feature catalog), with a
    `FrontendFeature` whose `lazyExtensions` contribute the header button.
    The dashboard tile moved from the host list to
    `features/task-deck/dashboardTiles.ts` (S8's registry), unchanged except
    for `owningFeatureToggle: 'task-deck'`; its body copy moved to the
    feature's catalog (ADR 0490). No module outside the package imports it.
  - **Toggle (ADR 0820 §8.2).** The id was in `RETIRED_TOGGLE_IDS` (the ADR
    0134 graduation), and is taken off it: leaving it there would delete every
    stored override of the restored toggle at each boot. The reconciler has
    deleted task-deck rows at every boot since 2026-06-24, so none exist and
    the new `toggleDefault` (`status: 'on'`, tenant bucket, category
    `Agents`) leaves every workspace as it was (ADR 1106 D3.4).
  - **Mover rules (ADR 1106 D3.5).** The route `GET /host/openwop-app/tasks`
    calls `requireFeatureEnabled('task-deck')` before its `runs:read` check
    (404 when off, the ADR 0419 plan check when sellable); the route never
    used `requireOrgScope`, so `authorizeOrgScope` does not apply. The
    `openwop:tasks.deck` tool resolves `resolveFeatureAccess('task-deck')`
    after its no-acting-user check and returns a typed `feature_disabled` /
    `not_entitled`. No surface, no daemon, no scheduler jobs, no eraser or
    exporter (it owns no rows).
  - **Catalog.** `bundles.json`: core → `agents` (sellable). The
    import-closure allowlist drops `task-deck` from `auditCore` (no site
    names it, so the ceiling does not move). `ACKNOWLEDGED_UNSEEDED` gains
    `task-deck`: it is a projection over runs with no store of its own.
- **§6 deploy order — a prerequisite, not done here.** MEASURED 2026-12-16,
  read-only, with `check-billing-config.mjs --cloud-run openwop-app-backend`
  against this branch's catalog: `agents` is priced, and production's
  narrowed `free` plan holds `scheduled-agent-chats` and `goals` from it
  ("missing: task-deck, advisory-board, insights-suite, twin-recall"; 0 errors,
  because a priced bundle is buyable). Shipping this build first would refuse
  the run deck to every free-plan workspace not on the superadmin list until it
  bought `agents`. Before the
  build that carries this change deploys, the operator adds `task-deck` to
  `PLAN_FEATURES.free` (as for `goals` in #6795) and re-runs
  `check-billing-config.mjs --cloud-run openwop-app-backend`.
- **No wire change, no RFC.** `/host/openwop-app/tasks` is a host extension.
- **Proof:** `backend/typescript/test/core-shrink-w1-task-deck.test.ts`
  (catalog, un-retirement, default ON serves the route and tool, OFF for one
  workspace gives 404 and `feature_disabled` while another keeps serving) and
  `frontend/react/src/chat/__tests__/chatHeaderFeatureActions.test.tsx` (the
  slot hides an action while its feature is off or locked).

## Implementation note — P5 Wave 1: manual-tests → standalone (steward-only), structured-handoffs → `agents` (2026-12-16)

Two Wave 1 moves in one change. `core` goes from 51 to 49 (measured on `origin/main` `ef2cda9ad1`).
Both ids also leave the D4 allowlist's `auditCore` (they are excludable now); neither had a
site, so the ceiling does not move.

**`manual-tests` → standalone, steward-only (SYNTHESIS §5: "manual-tests |
steward-only | G4, G3").** G4 (#6779) and G3 (#6731) are merged.

- **Placement.** The id leaves `core` and joins no bundle. It is the steward's
  own QA surface (`stewardOnly`, ADR 0630 instance 4), so it may not be in a
  sellable bundle. Its `stewardOnly.inCore` reason is dropped, and
  `scripts/steward-only-incore.ledger.json` goes from `["manual-tests"]` to `[]`
  with an appended ceiling record of 0 (main's record kept as the prefix). No
  steward-only feature is core any more, so ADR 0630 P3's tier gate holds with
  an empty backlog.
- **Not sellable,** so the free-plan deploy order does not apply. A standalone
  feature is never paywalled (`isSellableBundleFeature` is false), and a
  narrowed plan still entitles it.
- **A toggle, because G2 is not merged.** `gen-distribution`'s "always-on ⊆
  core" rule still holds until G2 (#6769, U1's reachability criterion) lands,
  and manual-tests had no toggle. It gains one: `manual-tests`, category
  Platform, default **ON**, tenant-bucketed. The id was never a toggle before
  (ADR 0183/0196: no toggle, nav on `developer-tools`), so no stored row can
  override the new default. The stock distribution behaves as before (ADR 1106
  D3.4). When G2 lands, the toggle can stay: it is also the live switch.
- **Mover rules (ADR 1106 D3.5).** The three run routes call
  `requireFeatureEnabled('manual-tests')` first (404 when off). They are
  tenant-scoped with no `:orgId`, so `authorizeOrgScope` does not apply. The
  DSAR eraser and exporter stay registered unconditionally (D7: data outlives
  the switch). There are no tools, surfaces or jobs.
- **Frontend.** `features/manual-tests/` was already a registry-only package.
  The page now shows its not-enabled state unless both `developer-tools` (Gate
  B, unchanged) and `manual-tests` are on. The nav entry keeps
  `featureId: 'developer-tools'`.
- **Distributions.** `default` (in openwop-app) is exempt from the steward
  gate and keeps it. `no-sales` (include mode) already leaves it out. The
  exclude-mode `slim-proof` now lists it in `exclude`, which `generate()` would
  otherwise refuse. Any adopter exclude-mode manifest must do the same at its
  next sync. An include-mode manifest that names it is refused.
- **Seed coverage:** acknowledged as demo-data-free (a seeded run would report
  test results nobody produced).

**`structured-handoffs` → `agents` (SYNTHESIS §5: "(b, c) → agents; (a)
evidence route steward-only | G3, G4, S8, new toggle").**

- **Placement.** The id leaves `core` for the **sellable** `agents` bundle
  (beside scheduled-agent-chats, advisory-board, insights-suite, twin-recall),
  per SYNTHESIS §6. Backend: nothing outside the package and the registry
  imports it (the handoff record is core, `host/handoff/handoffRecord.ts`,
  and never imports it), so the D4 allowlist gains no site.
- **A new toggle, the same id it had before 2026-10-07.** `structured-handoffs`,
  category Agents, default **ON**, tenant-bucketed. It is not in
  `RETIRED_TOGGLE_IDS`, so no ADR 0820 §8.2 step applies. The toggle was
  removed on 2026-10-07 because stored per-workspace rows (a global "off") could
  hide the feature. From that date those rows had no declared default, and
  `pruneOrphanedConfigs` deletes such a row at every boot (`index.ts`,
  unconditional). So the restored default ON is what every workspace gets.
  *This is inferred from the code, not measured on the store.* The deploy check
  is: after the build ships, `GET /host/openwop-app/feature-toggles/admin/configs`
  shows `structured-handoffs` with `overridden: false`.
- **Every lane degrades when off (D3.2/D3.5).** The approval-handoff routes
  (`GET`/`POST …/reviews/:reviewId/handoff`) enter `requireFeatureEnabled`
  first: 404 when off, 403 when only the plan refuses. Both handoff observers
  (the evidence counter and the channel card) are wrapped in
  `whenHandoffsEnabled`, which resolves the toggle and the plan through
  `resolveOne` per event and skips on off or on a resolver fault. The
  approval-handoff eraser and exporter stay registered unconditionally. The
  routes are tenant-scoped (no `:orgId`), so `authorizeOrgScope` does not
  apply.
- **Core UI is gated (D3.3).** `chat/reviews/ReviewHandoff` stays in core
  chat. It reaches the feature over HTTP only (no import), and now renders
  nothing, with no request made, unless `useFeatureAccess('structured-handoffs')`
  is enabled and not plan-locked. A build without the feature resolves the
  unknown toggle as disabled, so the control disappears there too.
  **Deviation:** SYNTHESIS §5 named S8 (a review-card slot) as a prerequisite,
  so the control's code would leave such a build. S8's review slot does not
  exist yet, so the ~100 lines stay in the core chunk, gated. They are dead
  code in an excluding build, never a call to a missing route. Moving the
  control into the package behind a slot is an S8 follow-up.
- **The steward-only half is not split here.** The ADR 0829 P5 evidence route
  (`GET …/structured-handoffs/evidence`, `requireSuperadmin`) is steward
  tooling. G4's mark covers whole features only, so the route moves with the
  feature into `agents`. That is no wider than before: it was in core, so every
  build shipped it. It is not toggle-gated, because it reads across tenants and
  is not a workspace surface. A sub-module steward mark (SYNTHESIS §7) is a
  follow-up.
- **Sellable, so the ADR 0820 §6 deploy order is a precondition (not done
  here).** MEASURED read-only on `openwop-app-backend` 2026-12-16: `agents` is
  **priced** (two prices), `pro` and `team` hold `bundle:agents`, and
  `PLAN_FEATURES.free` does **not** list `structured-handoffs`. Shipping this
  build first would lock approval handoffs for every free-plan workspace
  (a purchase path exists, but that is still a behaviour change). Append
  `structured-handoffs` to prod `OPENWOP_BILLING_PLAN_FEATURES.free` **before**
  this build deploys, and re-run `check-billing-config.mjs --cloud-run …`.
- **Seed coverage:** acknowledged as demo-data-free (a seeded handoff would
  invent a request and a note nobody wrote).
- **Tests.** `adr0831-team-ledger.test.ts` no longer expects
  `structured-handoffs` to have no toggle (team-intent-ledger still does).

**G1b ledger (#6769, open).** Its `unreachableCore` ledger lists both ids as
`disposition: moves`. Whichever of this change and #6769 lands second drops
both entries in its own diff.

Proof: `backend/typescript/test/core-shrink-w1-manual-tests.test.ts`,
`backend/typescript/test/core-shrink-w1-structured-handoffs.test.ts`, the
updated `core-shrink-g4-steward-only.test.ts`, and a new gate case in
`frontend/react/src/chat/reviews/__tests__/reviewHandoff.test.tsx`.

## Implementation note — P5 Wave 1 W1d: tutorials → standalone (2026-12-16)

SYNTHESIS §5's row: "tutorials → standalone ← S8 `globalOverlays`, S4". S8 had
already moved the app-wide "Teach me this" hint onto the `globalOverlays` slot,
so `App.tsx` no longer imports the feature. This change does the S4 half for
this feature and moves it.

- **Reachability (U1).** Before the move, one core module reached the package:
  `host/exampleDataSeeders.ts` imported `tutorialsService` to build the
  `tutorials` example-data seeder (the allowlist's only `tutorials` site). The
  seeder now lives in `features/tutorials/exampleData.ts` and is contributed on
  `tutorialsFeature.demo.seeders`, the ADR 1031 seam that composes feature
  seeders after the host's. It is the first first-party user of that seam. Same
  id, copy and behaviour; it now runs after the host seeders, and none of them
  depends on it. No `dependsOn` names `tutorials`, and nothing else in either
  source tree imports the package, pinned by a source scan. The edges that
  remain go the other way, from tutorials to core features: to `walkthroughs`
  (the player, `requestWalkthroughLaunch`) and to `entities` (the kernel rows).
  Both stay in core, so the move is clean. Two places still LINK to
  `/tutorials/set-up-claude-code` as a URL string: a core module, the marketing
  content pages (`host/marketingContentPages.ts`), and the claude-code pair page.
  A link is not an import edge. In a build without tutorials those links point
  at a route the build does not have. They are recorded here, not cut, because
  they are content.
- **Placement: standalone, not sellable.** It is in no bundle and no `sellable:
  false` grouping. That is the synthesis's target, and the same placement as
  `orgs`. A standalone feature is never plan-gated (`isSellableBundleFeature` is
  false), so `OPENWOP_BILLING_PLAN_FEATURES.free` does not need to list it and
  the ADR 0820 §6 deploy order does not apply. A one-member non-sellable grouping
  would add nothing a manifest's `features: ["tutorials"]` does not already do.
- **Toggle.** It gains a new `tutorials` toggle (category Platform, default
  **ON**, `bucketUnit: tenant`, never in `RETIRED_TOGGLE_IDS`). D3.4: the stock
  distribution keeps it on, so no workspace changes. ADR 0490's always-on
  reasoning ("tutorials teach features a workspace may not have enabled yet")
  still holds for the default, and the toggle only adds a live off switch. Every
  lane resolves the toggle (ADR 1106 D3.5):
  - the four routes call `requireFeatureEnabled` first (404 when off);
  - the Tutor's two tools call `resolveFeatureAccess`, and return a typed
    `feature_disabled` when off;
  - `ctx.features.tutorials` is gated by the surface seam now that its id is a
    toggle id (dropped from `ALWAYS_ON_SURFACES`);
  - the frontend nav entry carries `featureId`, the page renders a "turned off"
    state, and the hint renders nothing, once access resolves off (loading
    renders as before).
  What stays unconditional:
  - the progress eraser and exporter, which register on import;
  - the `tutorial.*` phase chains, which are walkthroughs run by the core
    player;
  - the daily integrity gauge, which is a read-only count.
  The seed-coverage gate counts it as seeded (`demo.enableToggles`).
- **Allowlist.** `tutorials` leaves `auditCore`, and its one site is gone:
  ceilingHistory 389 → 388. The `entities` group keeps
  `features/tutorials/tutorialsService.ts`, because that edge is tutorials →
  entities.
- **Not in scope.** SYNTHESIS §"Steward-only" says 5 of the 6 shipped tutorial
  contents are openwop-app specific, and should move to their owning bundles or
  become steward-only. That is content work, a separate change.

Proof: `backend/typescript/test/core-shrink-w1-tutorials.test.ts` (catalog,
importer scan, generated registries, entitlement under a narrowed free plan,
and ON/OFF on every lane), plus the toggle cases added to
`tutorials-agent-tools.test.ts` and
`frontend/react/src/features/tutorials/__tests__/tutorialsToggle.test.tsx`.

## Implementation note — P5 Wave 1 (W1b): the operator consoles → `operator-console` (2026-12-16)

`heartbeat-admin`, `managed-tier-admin` and `runtime-posture` leave `core`
(51 → 48) for a new **`operator-console`** grouping (`group: operations`,
`sellable: false`), the second user of U7 after `chat-extras`. Its
prerequisites were S8 (FE registry slots, merged) and G2.

- **G2 at HEAD.** G2's mechanism is still #6769 (open), so this change does not
  depend on it. It applies the D6/U1 criterion directly: core is what the boot and
  entry graph reach. The backend already passed: only `features/index.ts` imported
  the three packages, and each fills a core seam that falls back to the env default
  when empty (`registerHeartbeatConfigProvider`, `registerManagedTierConfigProvider`;
  runtime-posture fills none). The **frontend did not**: `chrome/features.tsx` (an
  entry module) lazy-imported all three pages from `src/settings/`, and the clients
  lived in `src/client/`. So each page, its client, its test and its strings
  (102 keys × 4 locales, out of the `settings` namespace into one namespace per
  feature) moved to `features/<id>/`, each with a `FrontendFeature`. The core
  manifest no longer declares `/heartbeat-settings`, `/free-tier-settings` or
  `/runtime-posture`. A source scan in the new test pins that nothing outside the
  two registries and each feature's own directories imports them. #6769's
  `unreachableCore` ledger lists all three as `disposition: moves`; whichever of
  the two lands second drops those entries in its own diff.
- **Toggles (ADR 1106 D5 group A).** None had one; each gains a toggle with its
  own id, `category: Admin`, **default ON**, so the stock distribution behaves as
  before. Every route now calls `requireSuperadmin` FIRST and then
  `requireFeatureEnabled`: a non-operator still gets 403 whatever the toggle says,
  and an operator gets `404 {feature: <id>}` while it is off. Each nav entry keeps
  `superadminOnly: true` and adds `featureId: <id>`. The toggle gates the
  **console only**: the seam providers stay wired, so turning
  `heartbeat-admin` off never re-enables a loop the operator stopped, and turning
  `managed-tier-admin` off never moves the free tier. Seed coverage records each as
  intentionally unseeded (each edits one host-global row).
- **Excluded build.** A distribution without `operator-console` drops all three
  from both generated registries. Their routes are never registered (404), their
  toggles are unknown (`resolveToggle` → `null`, D7), and their nav and pages are
  absent. Pinned by booting with the three removed from `BACKEND_FEATURES`.
- **D7 caveat (the eraser rule's twin for config).** An excluded build loses the
  seam providers, so the loop and the free tier fall back to the env defaults. Do
  not drop `operator-console` from a live deployment that saved a heartbeat or
  free-tier setting unless that fallback is what the operator wants. The stored rows
  are host-global operator config with no tenant or subject (already exempt from
  erasure, census wave G), so no DSAR gap opens.
- **Billing.** Non-sellable, so no free-plan env change is needed (there is
  nothing to list on `PLAN_FEATURES.free`), no price can name it, and
  `check-billing-config` refuses any price, plan entry or trial that does. A
  narrowed plan that does not list the ids still entitles them (tested).
- **Import-closure list.** The three leave `auditCore` (they are no longer core,
  and `--check` refuses a non-core `auditCore` id). They had no `features` sites,
  so the site count and `ceilingHistory` do not change.
- **ADR 1106 D3/D3.5 mover rules.** D3.1: toggle with default ON. D3.2/D3.3:
  routes 404 through `requireFeatureEnabled`; nav hidden through `featureId`.
  D3.4: the stock distribution keeps them. D3.5: the routes are superadmin-only
  and host-global (no `:orgId`), so `authorizeOrgScope` does not apply; no tools,
  surfaces or daemons; the §6 deploy order does not apply because the grouping is
  never priced.

Proof: `backend/typescript/test/core-shrink-w1-operator-consoles.test.ts`, plus
the three features' existing backend and frontend tests (moved, not changed).

## Implementation note — P5 Wave 2 (W2d1): consent → standalone (2026-12-17)

`consent` (store, routes, UI, DSAR console, erasers, `feature.consent.nodes`)
leaves `core` (43 → 42) as a **standalone** feature: in no bundle and never
sold (ADR 0820 §4 still holds: OFF is permissive, so a protection is never paid
for). Prerequisites S9 (account-deletion hooks) and S10 (`host/consentSeam.ts`,
#6738, deny-by-default when absent per Q15) were merged.

- **Toggle: unchanged.** `consent` keeps its toggle, **default OFF**, tenant
  bucket. That is today's runtime state (ADR 1106 D3.4), and the CONS-5 reason
  for not flipping it still holds: ON under the opt-in default would start
  denying analytics and marketing for every subject with no record. Its routes
  keep their existing gating (the policy and regime lanes 404 when off; the
  DSAR lane is RBAC-gated, never toggle-gated, CONS-5).
- **Core imports cut (U1).** Publishing already asks the seam (S10) and the
  account delete hashes through `host/subjectKeyHash.ts` (S9). The last host
  edge was `host/demoCdpSeed.ts` → `consentService`: the CDP showcase wrote a
  consent policy and 40 records. Those rows are this feature's own, so they
  moved to a new `demo-consent` seeder (`features/consent/exampleData.ts`,
  contributed on `consentFeature.demo.seeders`, `dependsOn: ['demo-cdp']`).
  Same policy guard, same 40 records. **One deliberate change in the clear:**
  as its own step it runs FIRST in a clear-all (reverse registry, and feature
  seeders come last), while the analytics identity links still map each demo
  session to a demo CRM contact. The old clear ran `deleteSubject` per session
  after the links were gone; run first, that DSAR fan-out would resolve each
  session to its contact and erase the contact. So the step deletes the consent
  records only (no tombstone, so no readmit is needed and a re-seed is never
  refused). `demo-cdp-seed.test.ts` pins that no CRM contact is lost.
- **Reachability ledger.** consent joins `coreClosure` as **transitive**
  (40 → 41, a growth record with its reason): no host module or core feature
  imports it, but cdp and crm (reached from host code) and analytics (reached
  from core features) import the store, so a core-only build still compiles
  it. It leaves that list when those packages leave the core closure.
- **Import-closure allowlist.** `auditCore` drops `consent`, and the whole
  32-site `consent` group goes: the demoCdpSeed site is cut, and the other 31
  sites belong to the nine importers below, whose edges are now declared. With
  `commerce/orderSource.ts` × analytics (its only analytics import was the
  consent gate; see the correction below) the list goes 376 → 343.
- **Erasure (Q5).** The three erasers and exporters (record + tombstone, topic
  opt-outs, per-client grants) now register through
  `features/consent/subjectData.ts` (`registerSubjectData()`), which
  `feature.ts` calls. So a ledgered distribution that drops consent after
  shipping it can keep them without the routes. Registration is unchanged in
  the default build.
- **Billing.** Standalone is never plan-gated, so no `PLAN_FEATURES.free`
  change is needed and the ADR 0820 §6 deploy order does not apply.

> **Correction to Q15's mechanism (W2d1, 2026-12-17): `buildRequires`, not
> `dependsOn`.** Q15 says the consumers declare `dependsOn: ['consent']`. The
> nine features that import the consent store were verified against the code
> (`git grep` of `features/consent/` imports, 31 sites): analytics,
> campaign-connectors, campaign-journeys, cdp, crm, destination-sync, email,
> funnels, whatsapp, and no other. Each one does need consent in the BUILD: the
> import compiles the store, and without the feature registered the store reads
> its toggle as unregistered, which `isAllowed` treats as OFF, which is
> permissive. That is the opposite of Q15's deny-by-default.
>
> But `dependsOn` is also the ADR 0194 runtime graph, and on these edges it would
> change live behaviour in two measured ways:
>
> 1. **Bundle activation turns consent ON.** `bundleClosure` adds each feature's
>    `dependsOn`, and `enableBundleForTenant` writes an ON override for every
>    toggled id in it, from the store and from billing's grant. Enabling or buying
>    crm, marketing or CDP would switch the tenant's consent from permissive to
>    enforcing, which under the opt-in default denies sends to every subject with
>    no record (the CONS-5 hazard).
> 2. **The disable-lock fires on the stock defaults.** `analytics` defaults ON and
>    `consent` defaults OFF, so `computeDisableBlockers` would refuse every
>    superadmin save of the consent toggle that leaves it globally off (including
>    a per-tenant rollout, and reverting to the default) while analytics is on.
>    ADR 0648 D2 had already left `crm → consent` undeclared for the same reason
>    ("a consent-off tenant must not lose CRM").
>
> So the edge is a new field, `BackendFeature.buildRequires`, read only by
> `gen-distribution` (`featureBuildDeps`). It joins the same closure as
> `dependsOn` (a manifest that ships a consumer without consent is refused, and
> the import-closure check treats the edge as declared), and has no runtime
> effect: no disable-lock, no bundle pull-in, and the ADR 0194 parity test and
> `FEATURE-DEPENDENCIES.md` are unchanged. If the user wants the runtime lock as
> well, each line becomes `dependsOn: ['consent']`, once the two effects above
> are accepted.
>
> `no-sales` (include-mode: core + commerce + crm) now names `consent` in
> `features`, since its crm bundle requires it.
>
> **DECIDED 2026-12-17 (the release manager, on #6861's review): `buildRequires`
> stands.** It keeps today's runtime behaviour, which a runtime `dependsOn` would
> not. Q15's "`dependsOn` from crm/marketing/cdp/integrations" is superseded on
> the BUILD axis by `buildRequires`; whether to add the runtime lock as well is a
> separate question for the user, not part of this move. `featureBuildDeps` is
> the one reader (the billing move, #6859, adopts it unchanged). It reads a key
> only as a property at the start of its line, so a comment that quotes
> `buildRequires: [...]` is never an edge (the first cut read consent's own doc
> comment as a consent → consent self-edge).

> **CORRECTED 2026-12-17 (review block on #6861 at `78b75d4444`): two modules
> outside the nine reached consent's own decision through analytics' gate.**
> `analytics/consentGate.ts` re-exports `consent/visitorConsent.ts`, which reads
> an unregistered consent toggle as permissive. `forms/publicSubmit.ts` (its
> visitor-key decision) and `commerce/orderSource.ts` imported it, and
> `{"features":["forms"]}` generates without consent, so in such a build forms
> kept the visitor's session key without consent and verified tokens itself,
> against Q15 and the seam's contract. Both now ask `host/consentSeam.ts`
> (`forms/submissionSinks.ts` takes the context type from there too), so the
> answer is the feature's when it is composed and a deny when it is not. With
> consent composed the behaviour is identical: the port forwards to the same
> functions. An audit found no other importer of the gate or of
> `consent/visitorConsent.ts` outside the nine consumers, and the W2d1 test now
> pins that, and runs the forms gate (`visitorSessionDecision`, extracted
> unchanged) in a graph without the feature.

Proof: `backend/typescript/test/core-shrink-w2-w2d1.test.ts` (catalog, build
closure, the absent seam, DSAR and erasure without the feature, the runtime
gates while off), `demo-cdp-seed.test.ts`, `core-shrink-consent-seam.test.ts`.

## Implementation note — P5 Wave 2 (W2d2): billing and portability → `monetization` (2026-12-17)

**Decision note (2026-12-17): U3 implemented.** `billing` and `portability` leave
`core` for a new **`monetization`** grouping (`group: operations`,
`sellable: false`), the third user of U7 after `chat-extras` and
`operator-console`. ADR 1106 carries the matching addendum (it overrides group C's
"billing stays in core").

- **Prerequisites at HEAD.** S10.6 (#6737: the ONE Stripe client is
  `host/stripe/stripeApi.ts`), S9 (`routes/account.ts` reaches billing only through
  the account-deletion hooks) and S7 (the funnel digest starts from
  `billingFeature.onStart`) are merged, so no host module imports either package
  (`features/index.ts` and `features/registry.ts` aside). The marketplace split is
  **not** merged: the shop (`BundleShopPage`, `CreditPacksStrip`) and the lock
  page's upsell (`LockedUpgradePrompt`) still import billing's client and
  `ExportDataButton`. This change does not touch them; it builds against the
  `lockedUpsell` slot S8 already added (the shell names no feature), and leaves
  the shop to the marketplace split.
- **Toggles.** `billing` keeps its toggle and default (**OFF**), so production
  sees no billing change: same routes, same webhook, same resolver, same seams.
  `portability` stays toggle-less: it serves the RFC 0098 export/import seam,
  and a per-tenant switch would hide a wire surface. It leaves core for build-only
  exclusion under U1 (its `unreachableCore` entry was already `moves`, and no
  module outside the registry imports it). Its subject eraser is reported
  `excluded`, not `missing`, by `subjectEraserExclusions.ts` in a build without it.
- **What an excluded billing means for entitlements (decided here).** A build
  without `monetization` behaves for every tenant exactly as billing **OFF** does
  today, which is the fail-open ADR 0176 ("toggle OFF ⇒ zero behavior change")
  and `host/entitlementSeam.ts` already specify, and nothing more:
  - no entitlement check is registered, so `resolveOne` and
    `requireFeatureEnabled` paywall nothing (a narrowed `PLAN_FEATURES` locks no
    feature);
  - no plan-limits resolver, so `resolvePlanLimit` is `null`: caps are unset and
    allowances (AI credits) are zero, as with billing OFF;
  - no prepaid-balance provider, so the managed provider draws 0 from balance and
    keeps its daily cap;
  - every `/billing/*`, `/public/pricing`, `/export*` and `/import` route is
    404, and the SPA reads the entitlements 404 as `'*'` (already tested in
    `featureToggles/__tests__/offlineEntitlement.test.tsx`).
  Toggles, RBAC and superadmin gates are unaffected; nothing else fails open.
  This fail-open is reachable only on a host that sets no selling or capping
  variable: any other refuses to boot without billing (the boot guard below).
- **Two guards, not prose** (added after review of #6859 at `f72dbf8b16`, which
  reproduced manifests that kept commerce or commerce-connect and dropped billing's
  webhook, and a priced build that would have sold nothing behind its paywall):
  - **Generation refuses a Stripe consumer without billing.** commerce and
    commerce-connect declare `buildRequires: ['billing']`, the build-closure field
    W2d1 (#6861) added for consent (its gen-distribution reader, `featureBuildDeps`,
    is copied here verbatim so the two merge cleanly; one mechanism, not two). They
    read `STRIPE_KEY_REF` / `verifyStripeSignature` and register on billing's
    Connect-event and subscription-invoice hooks. So a manifest that keeps either
    and excludes `billing` fails the closure, and the message names the consumer
    and the fix ("select the 'monetization' grouping"). Without it the consumer's
    charge path still compiles (through the import) while the ONE webhook that
    applies its Connect, `ccOrderId`, dispute and invoice events is gone: money
    taken, never recorded. A test pins that the declarers are exactly the backend
    packages importing billing, so a new importer that forgets the declaration
    fails. `buildRequires` has no runtime effect; `dependsOn: ['billing']` was
    rejected because it is a disable-lock on billing's toggle and would change
    today's admin behaviour. The 8 commerce import sites are now declared edges,
    so they leave the import-closure list (376 → 368). `no-sales` selects
    `monetization` (its composition is unchanged).
  - **Boot refuses a priced or capped host without billing (fail-closed).**
    `host/pricingRequiresBilling.ts`, called first in `registerBackendFeatures`:
    when any selling or capping variable is set and the composed registry has no
    `billing`, boot throws, naming the variables and the fix. The guarded set is
    `OPENWOP_BILLING_PLAN_FEATURES` (gating), `_PLAN_LIMITS` (ADR 0821 caps: without
    billing `resolvePlanLimit` is `null`, so free tenants would run unlimited),
    `_PLAN_PRICES`, `_BUNDLE_PRICES`, `_TOKEN_PACK_PRICES` and
    `_STANDALONE_BUNDLES`. Every other `OPENWOP_BILLING_*` variable the backend
    reads is listed as unguarded with the reason it cannot sell or cap alone
    (display copy, cadence, checkout options, trials and grace on a price, metering
    rates, exemptions, the funnel report); a test pins both lists against a grep of
    the backend, so a new variable must be classified. So `priced ⟹ gated` holds
    across distributions: an unpriced, uncapped build may drop billing (and then
    paywalls and caps nothing, as above); any other cannot. Every build that ships
    billing, production included, is unaffected (tested by booting the stock build
    with all six set). *(Widened on a second review of #6859 at `a5cd0b7195`, which
    found the first version guarded only plan features and bundle prices.)*
  - Still true and not guarded by code: a deployment that once took Stripe money
    should keep `monetization`, or Stripe retries and then disables its webhook.
    Moving the secret ref and hooks to `host/stripe/` (a follow-up seam) would let
    commerce stop compiling billing at all; the declared edge holds until then.
- **Invariants.** One Stripe client and one webhook URL with two secrets, the
  webhook routing order, money truth, `priced ⟹ gated` and the storefront
  settlement resolver are untouched (no payments code changed). The grouping is
  non-sellable, so `isSellableBundleFeature` is false for both ids and billing
  can never paywall itself or the lapsed-data door; no free-plan env change.
- **Ledgers.** Import closure: both ids leave `auditCore`; billing's 3 frontend
  marketplace sites stay listed (edges into an excludable feature), and its 8
  backend commerce sites are now declared (`buildRequires`), so the count goes
  376 → 368.
  Core reachability: `portability` keeps its `moves` entry as the record that
  authorised the exit. `billing` joins `coreClosure` (a core-only build still
  compiles it: the backend transitively, `routes/ucpRefMerchant.ts` →
  commerce → `billingService` for `STRIPE_KEY_REF`; the frontend through
  marketplace → billing). Its ceiling grows 40 → 41 with a record that says why,
  and that the marketplace split and the commerce seam remove it.

Proof: `backend/typescript/test/core-shrink-w2-w2d2.test.ts` (catalog, build
scope, the derived consumer list against an independent scan, the generation
refusal, the priced-boot refusal and the stock priced boot, never-paywalled, the
unpriced excluded build's 404s and fail-open entitlements
against a billing-ON contrast, the webhook routing order and money truth on a
toggle-off tenant), plus billing's and portability's existing tests.

## Implementation note — P5 Wave 2 (W2c): team-intent-ledger → `leadership`, entities (product half) → `content` (2026-12-17)

SYNTHESIS.md §5 Wave 2 rows `team-intent-ledger → leadership` (prerequisites: an FE
extraction from `features/projects`, a chat decision seam, a campaign-ops soft read,
a new toggle) and `entities (product half) → content` (S10 + U4). One PR, one commit
per feature. Core shrinks by two. Both bundles are **sellable**.

### team-intent-ledger → `leadership`

- **Frontend extraction.** `features/projects/{teamLedgerClient, ProjectLedgerTab,
  DecisionSuggestionsSection, PullRequestDriftCheck}`, `chat/conversations/ChannelLedgerPanel`
  and the record dialog from `chat/decisions/useRecordDecision` moved to
  `features/team-intent-ledger/`, with a `FrontendFeature` whose `lazyExtensions`
  declare everything (the entry chunk carries one descriptor). Their strings (77 keys
  from `projects`, 21 from `chat`, × 4 locales) moved to the `team-intent-ledger`
  namespace unchanged; `tabLedger` stays in `projects` because the host page renders
  the tab label.
- **Three slots (new, lazy, in `FeatureLazyExtensions`).**
  - `projectTabs` — the eager ADR 1090 field's lazy twin, plus `afterHostTab` so the
    Ledger tab keeps its place after Overview. `ProjectDetailPage` merges both.
  - `chatDecisionRecorders` — **the chat decision seam.** `chat/decisions/useRecordDecision`
    keeps its signature (ChatSidebar and TabSession are unchanged) but no longer
    imports the ledger: it takes the first recorder whose feature is visible and not
    plan-locked, asks it to `resolveTarget` the conversation, and renders its lazy
    `Dialog`. No recorder, a null target or a rejection offers nothing.
  - `channelMemberPanels` — `MembersPane` renders the ledger's bound-project panel
    through it.
- **campaign-ops soft read, as a host seam.** A registration-guarded import still
  compiled the ledger into every core-only build (G1b `coreClosure`: campaign-ops is
  host-reached, so the ledger became `transitive`). campaign-ops now reads a
  project's decisions through `host/projectDecisionLedger.ts`, which the ledger
  registers; no reader ⇒ the decisions section is left out. Its existing
  `featureAccessRefusal('team-intent-ledger', …)` gate is unchanged.
- **Toggle (new id, never retired).** `team-intent-ledger`, default **ON**, tenant
  bucket, category Leadership (D3.4: no workspace changes). It gates every ledger
  route (`requireFeatureEnabled` in the shared `requireProjectAccess` and the
  summaries route → 404), both chat tools (`resolveFeatureAccess` → typed
  `feature_disabled`), the run-start stamp (no new stamp, so no drift check), the
  project-chat context block and the decision suggester's enqueue (no model call).
  A run already stamped keeps its context (replay reads the stamp, not the live
  toggle); the other observers keep recording; the superadmin evidence route is
  ungated. Frontend: strategy's roll-up and the campaign ledger section follow
  `useFeatureVisible('team-intent-ledger')`.
- **Import closure.** strategy's roll-up and the campaign ledger section now import
  the ledger's own package (they imported it through `projects` before): two new
  sites, both guarded on the toggle with a test; campaign-ops' site goes.

### entities (product half) → `content`

- **Kernel relocation (S10, completing #6735).** `entitiesService`, `taxonomyService`,
  `kernelAdapter` and the attribution eraser moved from `features/entities/` to
  `host/contentKernel/`, byte-identical apart from import paths and header notes
  (collection names, data-catalog owners and log ids unchanged). #6735 left
  `kernelAdapter` behind as "not a pure relocation"; moving the whole service with
  it is one. The kernel keyed and namespace grammar (`common.ts`) moved too, as
  `namespace.ts`; its one feature import (`projects`' `getProject`, for a
  project-scoped type or taxonomy) became a seam, `registerContentProjectLookup`,
  which the projects feature (core) registers. Unregistered, a non-root namespace
  is refused as not found. `entityLocaleContext` (it reads the entities-localization
  toggle) stays in the product.
- **Who imports the kernel now.** cms, commerce, crm, job-search, service-desk,
  tutorials, bi's service and the two host demo seeders all import the host, so 11
  import-closure sites go and `host/demoEntitiesSeed.ts` leaves the ADR 1176
  host→feature fixture. Only bi's metrics page (non-core) still imports the product.
- **Boot.** The attribution eraser registers in `host/hostSubjectErasers.ts` and the
  system index sweep starts from `routes/registerAllRoutes.ts`
  (`hostExt:systemIndexSweep`), so a build without the product still erases kernel
  row authors and keeps the kanban, commerce and media indexes in repair. The
  product keeps its routes, chat tools, surface, content resolvers, key-scope
  grammar, project-delete cascade and the `entities-localization` sub-toggle.
- **Toggle.** Unchanged: `entities`, default OFF (D3.4).

### Both

- **Catalog.** `bundles.json`: `team-intent-ledger` core → `leadership`, `entities`
  core → `content`. Both leave `auditCore`. Import-closure ceiling 376 → 366
  (−11 entities, −1 campaign-ops, +2 guarded FE sites). G2 / G1b: neither id is
  in `coreClosure` (`gen-distribution --check` exact). `FEATURE-DEPENDENCIES.md`
  regenerated (5 soft reads into entities and campaign-ops' always-on read go).
- **§6 deploy order — a prerequisite, not done here.** MEASURED 2026-12-17,
  read-only, `check-billing-config.mjs --cloud-run openwop-app-backend` against
  this branch: production's narrowed `free` plan lists 4 of 5 `content` features
  and **ERRORs** on `entities` ("locked and has no price"); `leadership` is priced,
  so the ledger would be paywalled for every free-plan workspace. Before this build
  deploys, the operator adds **`"team-intent-ledger", "entities"`** to
  `OPENWOP_BILLING_PLAN_FEATURES.free` (simulated locally with both added: 0
  errors). `pro` already holds `bundle:content` and `bundle:leadership`.
- **No wire change, no RFC.** All routes are host extensions.
- **Proof:** `backend/typescript/test/core-shrink-w2-w2c.test.ts` (catalog, build
  scope, toggles, the ledger OFF for one workspace → 404 + `feature_disabled` with
  another serving, entities' toggle still gating, and an excluded build where both
  404 while the kernel mints, writes, validates a project namespace and is erased);
  `frontend/react/src/chat/decisions/__tests__/recordDecisionSeam.test.tsx` (the
  seam), `features/team-intent-ledger/__tests__/recordDecision.test.tsx` (the
  ledger's recorder through the seam), `features/__tests__/projectTabs.test.ts`.

## Implementation note — P5 Wave 2 (w2b1): interactive-artifacts (producer half) → `canvases` (2026-12-17)

SYNTHESIS §5's row: "interactive-artifacts (producer half) → canvases ← S10 (type
registration to host), parity-test split, §8.2". A SPLIT, not a move: ADR 1106 D5
lists the feature in group B as a whole-feature move, which misses the registry
coupling (B-chat-ai §interactive-artifacts). Two commits.

- **S10, the type registration (commit 1).** `features/interactive-artifacts/artifactTypes.ts`
  moved unchanged to `host/interactiveArtifactTypes.ts`, and `createApp` registers
  it right after `seedHostArtifactTypes`. The four `interactive.*` types are
  substrate: `feature.bi.nodes` `run-metric` emits `interactive.chart`, slides and
  the document editor read the chart spec, typed persist gates on
  `isRegisteredArtifactType`, and the renderers are core chat. No module imports
  the feature for them, so no import edge would have caught a build that dropped
  them; a BI chart would have persisted untyped and rendered as raw JSON.
- **The parity-test split (commit 1).** The schema ↔ `ChartRenderer` half pins
  two core modules, so it moved to
  `test/interactive-artifact-schema-renderer-parity.test.ts` and runs in every
  build. The prompt ↔ renderer, render-node ↔ renderer and `TurnReceipt` pins
  stay in the feature's `promptCatalogParity.test.ts` (the CLAUDE.md "one per
  feature" parity file), because the prompt, the node pack and the tool ids leave
  with it.
- **Toggle (ADR 0820 §8.2).** The id was on `RETIRED_TOGGLE_IDS` (the ADR 0134
  graduation) and comes off it; leaving it there would delete every stored
  override of the restored toggle at each boot. The reconciler has deleted
  `interactive-artifacts` rows at every boot since 2026-06-24, so the new default
  (`status: 'on'`, tenant bucket, category `Canvases`) leaves every workspace as it
  was (ADR 1106 D3.4).
- **Mover rules (ADR 1106 D3.5).** No routes, so no `authorizeOrgScope`. Both
  chat tools resolve `resolveFeatureAccess('interactive-artifacts')` (toggle and
  plan through `resolveOne`): `render` after its acting-user check, `get` after its
  fail-empty no-user answer. Off gives a typed `feature_disabled`, a plan refusal
  gives `not_entitled`. No surface, daemon, eraser or exporter: the rendered rows
  are ordinary run artifacts with their own owner. The node and agent packs stay
  `requiredPacks` of the feature, so an excluding build no longer pins them.
- **Catalog.** `bundles.json`: core → `canvases` (sellable, priced). The D4
  allowlist drops it from `auditCore`; it had no site, so the ceiling does not
  move. The G2 ledger already records it as `disposition: moves`.
  `ACKNOWLEDGED_UNSEEDED` gains it (a seeded artifact would invent a chat turn).
- **§6 deploy order — a precondition, not done here.** MEASURED 2026-12-17,
  read-only, `check-billing-config.mjs --cloud-run openwop-app-backend` plus
  `gcloud run services describe`: `canvases` is **priced**, `pro` and `team`
  hold `bundle:canvases`, and `PLAN_FEATURES.free` does **not** list
  `interactive-artifacts`. Shipping this build first would refuse the Visualizer
  to every free-plan workspace not on the superadmin list. Before this build
  deploys, the operator appends `interactive-artifacts` to prod
  `OPENWOP_BILLING_PLAN_FEATURES.free` and re-runs `check-billing-config.mjs
  --cloud-run openwop-app-backend`.
- **No wire change, no RFC.** The artifact types and their ids are unchanged;
  only the module that registers them moved.

Proof: `backend/typescript/test/core-shrink-w2-w2b1.test.ts` (catalog,
un-retirement, importer scan, generated registries, ON/OFF on both tools, the
narrowed-plan entitlement, and an excluded build that still registers and validates the
`interactive.*` types) and
`backend/typescript/test/interactive-artifact-schema-renderer-parity.test.ts`.

## Implementation note — P5 Wave 2 (w2b1): usage-analytics (dashboard half) → `governance` (2026-12-17)

SYNTHESIS §5's row: "usage-analytics (dashboard half) → governance ← S10
(`recordUsage`), the S8 ai-spend tile". A SPLIT. Two commits.

- **S10 was already done.** #6734 (S10.3) moved `recordUsage` and the
  `usage:rollup` store into `host/usageRollup.ts`, so `host/exchange/dispatchTurn.ts`
  writes the rollup on every turn in every build, with or without the dashboard.
  The collection keeps its declared owner id (`usage-analytics`), as #6734 chose; the
  catalog owner is documentation, and no gate requires a core owner.
- **S8, the tiles (commit 3).** The `ai-spend` and `cost-by-model` tiles moved from
  the dashboard's host list (`dashboard/allTiles.ts`) to
  `features/usage-analytics/dashboardTiles.ts`, listed in
  `features/dashboardTiles.registry.ts`, unchanged (same ids, which are the
  persisted layout keys; tier, order, size and `owningFeatureToggle`). Their client,
  `src/client/usageAnalyticsClient.ts`, a core file for a non-core feature, moved
  into the package with them. The tile bodies' copy moved to the feature's catalog
  (the `dashboard` catalog keeps the labels and `tileError`). Both tiles are lazy
  and only the lazy dashboard imports the tile registry, so the entry chunk does not
  grow. The brief named only `ai-spend`; `cost-by-model` reads the same client, so
  moving one without the other would have kept the client in core.
- **Ledger flip.** The G2 ledger (#6769) recorded usage-analytics as
  `disposition: stays` ("not a reviewed move candidate"). It is now `moves`, citing
  the user's "aggressive Wave 2" decision of 2026-12-17 and SYNTHESIS §5. A `stays`
  entry cannot leave core, so the flip is what authorises the exit.
- **Toggle.** Unchanged: `usage-analytics`, default **OFF**, tenant bucket. It never
  lost its toggle and was never retired, so ADR 0820 §8.2 does not apply. D3.4:
  the stock distribution keeps today's state (off).
- **Mover rules (ADR 1106 D3.5).** The one route already goes through
  `authorizeOrgScope(req, {toggleId: 'usage-analytics'}, 'host:members:manage')`,
  which resolves toggle and plan (404 off, 403 not entitled). The nav entry already
  carries `featureId`, and the page already gates on `useFeatureAccess`. No tools,
  daemons, erasers or exporters (the rollup is not subject-keyed).
- **Catalog.** `bundles.json`: core → `governance` (sellable). The D4 allowlist
  drops it from `auditCore` (no site, ceiling unchanged). Seed coverage already
  acknowledged it ("derived usage metrics — self-populates").
- **§6 deploy order — a precondition, not done here.** MEASURED 2026-12-17,
  read-only (`check-billing-config.mjs --cloud-run openwop-app-backend`, `gcloud run
  services describe` as the deployer): `governance` is **unpriced**, `pro` and `team`
  hold `bundle:governance`, and `PLAN_FEATURES.free` does **not** list
  `usage-analytics`. In a sellable bundle the id becomes plan-gated, so a free-plan
  workspace that turned the dashboard on would lose it with no price to buy it back
  (the `tool-output-compaction` case). Before this build deploys, the operator
  appends `usage-analytics` to prod `OPENWOP_BILLING_PLAN_FEATURES.free` and re-runs
  `check-billing-config.mjs --cloud-run openwop-app-backend`.
- **No wire change, no RFC.** `/host/openwop-app/usage/*` is a host extension.

Proof: the usage-analytics block of `backend/typescript/test/core-shrink-w2-w2b1.test.ts`
(catalog and ledger, importer scan over both trees, generated registries, route
404 while off and 200 while on, the narrowed-plan entitlement, and an excluded build whose route is
gone while the host still records usage), plus the feature's moved frontend tests.

## Implementation note — P5 Wave 2 (w2a1): chat-export and conversation-search → `chat-extras` (2026-12-17)

SYNTHESIS.md §5 Wave 2 lists `chat-export (product half) → chat-extras ← S10, S8
header button, §8.2` and `conversation-search → chat-extras ← the chat-export split,
an FE featureId gate, §8.2`. One PR, both moves. Core shrinks by two. The grouping
is `sellable: false` (U7), so billing never sees either id.

- **Decision record.** chat-export was ADR 1106 group C ("stays: it owns
  `authorizeConversationRead`"). S10 (#6733) moved that predicate and the transcript
  renderer to `host/`, which removed the reason. ADR 1106 D5 carries a dated
  correction note. This split is the Wave 2 plan the release manager assigned, not a
  user U-decision.
- **The prerequisite was already met.** After #6733 no module outside each package
  and the registry imports either one (measured by the new test's scan of both
  source trees). The G2 ledger entry for chat-export flips `stays` → `moves` with
  that reason; conversation-search was already `moves`.
- **Toggles (ADR 0820 §8.2).** Both ids were in `RETIRED_TOGGLE_IDS` (the ADR 0134
  graduation) and come off it. Each gets a default-ON `toggleDefault` (tenant
  bucket, category `Chat`), so every workspace keeps today's behaviour (ADR 1106
  D3.4). `ACKNOWLEDGED_UNSEEDED` lists both: neither owns a stored row.
- **Mover rules (ADR 1106 D3.5).** `GET /chat-export/:sessionId`,
  `POST /chat-export/import` and `GET|POST /chat/search` call
  `requireFeatureEnabled` first (404 naming the feature when off). The
  `openwop:conversations.export-document` and `openwop:conversations.search` tools
  resolve `resolveFeatureAccess` and return a typed `feature_disabled`, never an
  empty result. The export-document tool still checks the `documents` toggle after
  its own. No surfaces, daemons, scheduler jobs, erasers or exporters. The legacy
  search-index purge runs on the first search, so it never runs while the feature
  is off. A build without the feature leaves any legacy rows in place, as a
  deployment that never searched does today.
- **Frontend, the "S8 header button".** There is no chat-export header button. The
  feature's controls are the Export (Markdown, JSON) and Import items of the ⋯ menu,
  in two places: `ChatHeader` (standalone chat) and each `TabSession` (multi-tab
  deck). Both use the shared `useConversationActions` hook for the import flow (file
  input, ChatGPT archive picker, list refresh, opening the result). The
  `chatHeaderActions` slot (#6840) renders self-contained buttons with no session
  context, so it would have meant moving these items out of the menu into a new
  button in two surfaces. That is a UX change this move does not need. They are
  gated on the feature id instead, like conversation-search's results:
  `chat/chatFeatureGates.ts` `useChatFeatureUsable(id)` (visible and not
  plan-locked). `ChatSidebar` passes `onExport`/`onImport` to `ChatHeader` only
  behind the gate, and `ChatHeader` already rendered neither item without them.
  `TabSession` builds the items and the hidden file input only behind it. The
  conversations rail renders `MessageSearchResults` (and so sends a search) only
  while `conversation-search` is usable. Otherwise its title filter stands alone
  and says "no matches" itself. A build without the features registers no toggle,
  which resolves as not visible, so the controls are hidden there too. The client
  code stays in core `client/`, which is outside `src/features/`, so it is not an
  import-closure or ADR 0630 edge.
- **Catalog.** `bundles.json`: both ids leave `core` (43 → 41) for `chat-extras`.
  The import-closure allowlist drops chat-export from `auditCore`. No site names
  either id as a target, so the ceiling does not move.
- **Billing.** Non-sellable: no `PLAN_FEATURES.free` change and no price.
- **No wire change, no RFC.** All routes are `/host/openwop-app/*` host extensions.
- **Proof:** `backend/typescript/test/core-shrink-w2-w2a1.test.ts` covers the
  catalog, un-retirement, build scope (an include manifest with and without
  `chat-extras`), default ON serving every lane, and OFF for one workspace (404 and
  `feature_disabled` per lane, with another workspace and the sibling feature still
  serving). `frontend/react/src/chat/__tests__/chatFeatureGates.test.tsx` covers the
  rail sending no search while off or locked, and both menus building Export/Import
  only behind the gate.

## Implementation note — P5 Wave 2 (w2a2): prompts, profile-memory and memory-auto-extract → `chat-extras` (2026-12-17)

SYNTHESIS §5 lists `prompts → chat-extras ← S2, a portability provider, FE
src/prompts → features/prompts, §8.2` and `profile-memory + memory-auto-extract →
chat-extras ← S1, S8 profileTabs, §8.2 ×2, U2`. One PR, four commits: the two S8
slots it needed, then each move. `chat-extras` stays `sellable: false` (the
chat-autotitle note above), so no free-plan env change is needed.

- **Slot 1, `profileTabs` (S8).** A lazy `FeatureLazyExtensions.profileTabs`, read
  by `featureProfileTabs()` and rendered by `features/profiles/ProfilePage` after
  the host's tabs and before the twin tab. The listing rule is TWIN-UX-1 applied to
  every contributed tab (`contributedProfileTabs.ts`): listed while the feature is on
  and not plan-locked, and also while the toggle read is loading or failed, so
  `?tab=memory` never bounces on a cold load; the panel says which of ready, checking
  or "could not check" it is. ProfilePage is a lazy route, so the reader's top-level
  await costs the entry chunk nothing.
- **Slot 2, `chatMounts`.** Not in SYNTHESIS: found while moving prompts. The chat's
  `/p-<slug>` commands were registered by an effect in `chat/ChatTab.tsx` that
  lazy-imported `chat/promptCommands.ts`, which reads the `prompts` namespace.
  Moving the module into the feature would have made the chat import a feature
  (an ADR 0630 layer-1 edge), and leaving it would have kept a core module that
  reads a feature's catalog and calls its routes in every build. The slot renders
  each feature's mount (a component with no UI) in both chat shells while the
  feature is visible and not locked, and unmounts it when that stops, so the mount's
  effect cleanup removes what it registered. ChatTab lazy-loads the slot.
- **prompts (commit 3).**
  - **The FE directory was a split, not a move.** `src/prompts/` held two things:
    the RFC 0028 template client (`types`, `promptsClient`, `bundledPrompts`, the
    browser-local `userPrompts`, and the builder's `PromptPickerInput`), which the
    builder inspector and sign-in adoption use and which stays core, and the library
    UI (`PromptLibraryPage`, `TeamLibrary`, `teamLibraryClient`, `PromptViews`,
    `tierOneLint`), which moved to `features/prompts/` with `chat/promptCommands.ts`.
    The `prompts` catalog moved with the UI and is now a lazy feature catalog (it was
    an eager area catalog); the picker's five strings moved to `builder`
    (`promptPicker*`). The `/prompts` route left `chrome/features.tsx` for the
    feature's `routes.tsx` (`nav.featureId: 'prompts'`), and its page spotlight left
    `walkthroughs/corePageSpotlights.ts` for the feature's lazy extensions module.
  - **The portability provider.** `features/portability` imported
    `promptLibraryService` for the RFC 0098 `prompt-template` kind. The handler moved
    verbatim to `features/prompts/portabilityProvider.ts` and registers on a new host
    seam, `host/portabilityKindSeam.ts` (host, not portability, because U3 moves
    portability out of core too, and neither feature may import the other). The dedup
    claim stays portability's (lent as `ctx.claimImport`). No provider ⇒ the kind
    exports nothing and each imported item is `skipped` with a reason, never `failed`.
  - **Toggle (ADR 0820 §8.2).** `prompts` left `RETIRED_TOGGLE_IDS` and has a
    `toggleDefault` again (`status: 'on'`, tenant bucket, category `Chat`). The boot
    reconciler has deleted its rows since 2026-06-24, so every workspace keeps today's
    state (ADR 1106 D3.4).
  - **Mover rules (ADR 1106 D3.5).** The six routes go through `authorizeOrgScope`
    (toggle first, 404, then the org scope; the plan check is a no-op because the
    grouping is not sellable). The `ctx.features.prompts` surface is gated at the seam
    now that the toggle is registered. The `prompt` share resolver names
    `toggleId: 'prompts'` (it was `null` because the feature had no toggle). The
    portability provider resolves the toggle: off ⇒ no prompts exported, imports
    skipped with a reason. The DSAR eraser and exporter stay registered whatever the
    toggle says. The frontend hides the nav entry and the `/p-` commands while off.
  - **Catalog.** `bundles.json`: core → `chat-extras` (43 → 42). Seed coverage records
    it as intentionally unseeded (a seeded entry would fabricate a colleague's prompt;
    the My prompts tab already shows the bundled samples on a demo host). It was never
    in the import-closure `auditCore`, and no kept module imports it now, so the site
    count does not move.
- **profile-memory + memory-auto-extract (commit 4, user decision U2, 2026-12-10).**
  - **Together, and coupled.** S1 had already cut the only host import
    (`persistExchange`). Both ids left `RETIRED_TOGGLE_IDS` and got default-ON tenant
    toggles (category Chat). memory-auto-extract declares `dependsOn:
    ['profile-memory']`, and its close observer runs only while BOTH toggles are on for
    the person's workspace (`memory-auto-extract/toggle.ts`, new skip reason
    `feature-off`, checked after the lane's pure checks so a non-personal close still
    pays nothing, and before the grant read and any model call). The Memory tab is where
    the consent switch lives and where learned facts are reviewed and deleted, so
    extraction with that tab hidden would be the "fail-closed but invisible" outcome U2
    was decided to prevent, only inverted (running, and invisible).

    > **CORRECTED 2026-12-17 (the release manager, merge chain T16): `buildRequires`,
    > not `dependsOn`.** The runtime `dependsOn: ['profile-memory']` locked Personal
    > Memory on while extraction is on (an ADR 0194 disable-lock, with extraction
    > default ON), the same side effect W2d1 and #6865 rejected, and it failed the
    > ADR 0439 parity test (a declared dependency with no import). memory-auto-extract
    > now declares `buildRequires: ['profile-memory']`: a build that ships it ships
    > Personal Memory, and there is no toggle lock. The runtime guard is the close
    > observer's own check of both toggles (`toggle.ts`), unchanged.
  - **Gates.** The memory and knowledge read and add routes (2 + 5) ask `profile-memory`
    first; reading the grant and opting in ask both toggles on the person's HOME workspace
    (404 while off; the consent switch already hides on a 404).
  - **Rule (review of #6863, release manager's call, 2026-12-17): deletion and withdrawal
    are always allowed.** Toggle gates never apply to the profile-memory DELETE routes
    (a note, which also forgets a learned fact; a knowledge binding; a knowledge
    document) or to the extraction opt-out (`DELETE …/memory-extraction`). Host recall
    (`host/subjectMemory.ts`) keeps using what exists while Personal Memory is off, so a
    person must always be able to remove it; and ADR 0982 already says opting out is
    always allowed, from whichever workspace the person is in. The first version of this
    change gated both, and the opt-out gate checked the ACTIVE workspace, so a person in
    a shared workspace with the toggle off got a 404 on withdrawal while their personal
    lane kept extracting. Pinned in `core-shrink-w2-memory.test.ts`. Chat recall of a person's memory is host
    (`host/subjectMemory.ts`, `host/chatContext.ts`), so neither toggle stops recall of
    notes that exist; they hide curation and stop new learning.

    > **DECIDED 2026-12-17 (user: "off means off"; supersedes the "recall continues"
    > note above).** While `profile-memory` is off for a workspace, or the feature is
    > not in the build, a `per-user` agent neither recalls the person's own memory
    > (`user:<id>`) nor writes to it, and a twin agent does not borrow it. One gate,
    > `host/personalMemoryGate.ts`, read at the two places the person's scope is
    > reached: the two async resolvers in `host/agentKnowledgeComposition.ts` (chat
    > context, live dispatch, the agent runner, the knowledge preview), where
    > `resolveAgentMemory` then answers the fail-closed `agent:<id>:personal-off`
    > sentinel, unwritable, instead of the person's scope; and twin borrowed recall
    > (`features/twin/borrowedRecall.ts`), which reads the owner's notes only while the
    > toggle is on in the owner's HOME workspace (the bound KB documents, a separate
    > store under the same grant, are unaffected). Added on review of #6863 at
    > `7e60c79b51`, which found the twin path ungated. It
    > fails closed: an unregistered toggle (a build without the feature) or a failed
    > toggle read counts as off. Nothing is deleted: the notes stay stored, and listing
    > them (`GET …/profiles/me/memory`, and the knowledge view) is now never refused,
    > like deleting and opting out, so a person can always see and erase what is kept.
    > In a build without the feature, a DSAR remains the way to erase it. The default
    > stays ON, so no workspace changes. A client-bound dispatch and every other memory
    > scope are unchanged. Pinned in `core-shrink-w2-memory.test.ts` (recall when ON,
    > nothing recalled and no write when OFF, listing while OFF, nothing recalled in a
    > build without the feature, twin recall of the owner's note ON and not OFF),
    > sabotage-witnessed by removing each gate.
  - **Frontend.** `features/profiles/ProfilePage` no longer imports the two tabs: the
    feature declares them through the new `profileTabs` slot (same keys `memory` and
    `knowledge`, same order, labels moved from the `profiles` catalog to
    `profile-memory`). memory-auto-extract has no frontend of its own; its client stays
    in `features/profile-memory/`.
  - **Catalog.** `bundles.json`: both core → `chat-extras` (42 → 40). Both leave the
    import-closure `auditCore` (no sites, so the count does not move). Seed coverage
    records both as intentionally unseeded.
  - **Home, not active.** The grant routes and the extraction lane resolve the toggles
    on the same workspace, the person's home one (the only place extraction runs, ADR
    0982 D1), so a shared workspace's toggle can neither hide the switch nor block the
    opt-out.

Proof: `backend/typescript/test/core-shrink-w2-prompts.test.ts`,
`backend/typescript/test/core-shrink-w2-memory.test.ts`,
`frontend/react/src/features/profiles/__tests__/contributedProfileTabs.test.ts` and
`frontend/react/src/chat/__tests__/chatFeatureMounts.test.tsx`.

## Implementation note — P5 Wave 2 (w2b2): marketplace → standalone (2026-12-17)

> **DECIDED 2026-12-17 (the user, Wave 2 kickoff via openwop-app-76):**
> `marketplace` (registry, reviews, composer) leaves core as a **standalone**
> feature. Until now the G2 ledger marked it `stays` ("not a reviewed move
> candidate"); this change flips it to `moves` on that decision.

SYNTHESIS §5's row: "marketplace (registry/reviews/composer) → standalone ←
S10 (revocation + enablement), S8 upsell slot, `commerce-connect dependsOn`".
Core 43 → 42 for this id.

- **S10, done first as its own commit (behaviour identical).** Two halves of
  the package were core substrate, not marketplace product:
  - the **pack revocation kill switch** (`GET /revocations`, `POST`/`DELETE
    /packs/:packName/revocations`). It was never toggle-gated (ADR 0826 D5: a
    kill switch must not vanish with a feature) and its store and enforcement
    were already host code. The three routes moved to a core route module,
    `routes/packRevocations.ts`, mounted after `packs` in `ROUTE_MODULES`, with
    the same paths (they keep the `/marketplace/` segment, so the console's
    revoke dialog and every runbook keep working), the same superadmin gate,
    validation, audit rows and log event names;
  - the **per-workspace pack deny store** (ADR 0194 P3). It moved from
    `features/marketplace/packEnablementService.ts` to
    `host/packEnablementStore.ts`, and `host/packVisibility` now reads it as its
    default resolver instead of waiting for the feature to register one. Its
    half of `eraseMarketplaceSubject` (anonymize `disabledBy`) and of the ADR
    1170 exporter (`marketplacePackDisables`) moved with it as
    `erasePackEnablementSubject` / `exportPackEnablementSubject`, registered from
    the host boot list (`host/hostSubjectErasers.ts`). The namespace keeps its
    name `marketplace:pack-disable` (renaming a durable namespace is a data
    migration); its declared owner is now `host`. Without this, a build without
    the marketplace would have stopped honouring every saved deny row and lost
    the rows' eraser. The curation ROUTES stay marketplace's (toggle-gated
    curation UI).
  The S8 upsell slot was already in place: the locked page reads the
  `lockedUpsell` provider through the frontend registry, and billing's pages
  only LINK to `/marketplace/bundles` (a URL, not an import edge). So no core
  module imports the package.
- **commerce-connect declares `dependsOn: ['marketplace']`.** It imports
  `listingPricingHook` and `listingService`, and its paid listings are
  marketplace listings. Declared, the dependsOn closure refuses a manifest that
  keeps Commerce Connect without the marketplace, and the two allowlist sites
  become declared edges. Runtime effect: the ADR 0194 disable-lock now refuses
  turning the marketplace off while Commerce Connect is on for the same scope.
  Both toggles default OFF.

  > **CORRECTED 2026-12-17 (the release manager, merge chain T16): `buildRequires`,
  > not `dependsOn`.** The runtime disable-lock above is exactly the side effect
  > W2d1 (#6861) rejected for consent: an admin could no longer switch the
  > marketplace off while Commerce Connect is on. So commerce-connect declares
  > `buildRequires: ['billing', 'marketplace']` (billing from W2d2, #6859) and no
  > `dependsOn`. The build closure is unchanged (`featureBuildDeps` folds
  > `buildRequires` into the same closure, so a manifest that keeps Commerce
  > Connect without the marketplace is still refused and the two allowlist sites
  > stay declared edges); the disable-lock and the bundle pull-in are gone.
  > `FEATURE-DEPENDENCIES.md` keeps 16 declared `dependsOn` edges. The test pins
  > `buildRequires`, no runtime `dependsOn`, and a refusal whose only missing
  > requirement is the marketplace.
- **Placement: standalone, not sellable.** No bundle, no grouping, so it is
  never plan-gated and `OPENWOP_BILLING_PLAN_FEATURES.free` needs no change.
  The toggle (`marketplace`, default **OFF**, `bucketUnit: tenant`) is
  unchanged (D3.4: the stock distribution keeps today's state), and every
  marketplace route except the moved kill switch already called
  `requireFeatureEnabled`. Seed coverage already listed it as intentionally
  unseeded.
- **Excluded build.** A distribution without the marketplace (and so without
  Commerce Connect) keeps the kill switch, the deny store, its eraser and the
  deny rows' effect on authoring surfaces. It loses the store, registry,
  reviews, composer and SKILL.md import; the locked page falls back to its
  generic copy (no `lockedUpsell` provider). The nav's lock links and the
  billing page still point at `/marketplace/bundles` as a URL; in such a build
  that route is absent, recorded here like tutorials' content links, not cut.
  The review rows (`marketplace:review`) and their eraser leave with the
  feature (D7: data outlives code; G3's expected set).
- **Allowlist.** `marketplace` leaves `auditCore`, and its group (the two
  commerce-connect sites) goes: ceilingHistory 376 → 374. The `billing` group
  keeps the three marketplace page sites, because those edges are marketplace →
  billing.
- **Not in this change: assistant → `agents`.** The brief paired it with this
  move, but its S10 prerequisite (the pending-action queue to host) is not a
  small relocation, so it stops here and is reported. Measured on this branch:
  the queue is the `assistant:pending-action` store and ten functions inside
  `assistantService.ts`, plus `actionApproval.ts` (543 lines) and
  `actionExecution.ts` (472 lines), which register the `assistant-action`
  approval eligibility gate, decision handler, org resolver and projector.
  Enqueue calls `ensureAssistantAgent` (the CoS roster agent from the assistant's
  own `capability.ts`) to own the approval, so a host queue needs a new
  "who owns an action approval" seam before service-desk (support bundle) can
  enqueue `servicedesk.reply` without the assistant; execution depends on
  connections and on registering chain-backed workflows; the 551-line eraser
  covers both the graph and the queue and has to split. About 55 test files
  import these modules. The S8 `agentWorkspaceTabs` slot, the S4 seed
  (`host/demoOpsPlanningSeed.ts`) and the new toggle are each small, but without
  the queue move the package still cannot leave core.

Proof: `backend/typescript/test/core-shrink-w2-w2b2.test.ts` (catalog, G2
ledger, allowlist, importer scan, build closure (`buildRequires`), generated registries,
toggle default and OFF 404s, never plan-gated, and an excluded-build boot in
which the kill switch, the deny store and its eraser still work), plus the
existing marketplace, pack-enablement, revocation and erasure tests, updated
where they named the moved modules.

## Implementation note — P5 Wave 2 (W2b3): the pending-action queue moves to host (2026-12-17)

S10 prerequisite of **assistant → `agents`**. W2b2 (#6865) stopped at this seam
and reported its size; this PR is the host relocation alone. **The assistant
does not move here**: it is still core, and its toggle, bundle, seed and
`agentWorkspaceTabs` slot are the follow-up. Core count unchanged (43).

- **Commit 1, behaviour identical.** The PendingAction store and its ten
  functions leave `features/assistant/assistantService.ts` for
  `host/actionQueue/store.ts`. `actionApproval.ts` (the eligibility gate,
  decision handler, org resolver and projector) and `writeAuthority.ts` move to
  `host/actionQueue/`. Execution splits: the erasure guard, the per-kind policy,
  the failure receipt and `nudge` are host (`execution.ts`). A kind's executor
  is registered by its owner: the assistant keeps the three provider kinds and
  their chain-backed send workflows, and the service desk registers
  `servicedesk.reply` and its ticket-org resolver (`replyAction.ts`). Same
  namespace (`assistant:pending-action`, catalog owner now `host`), event names
  and log names. The approval wiring registers from the host route list
  (`actionQueue:approval`), not the assistant's boot. **This breaks the
  core↔support cycle (SYNTHESIS #43):** the host imports neither feature nor
  Connections, and service-desk no longer imports the assistant (the
  import-closure `service-desk` group of two assistant sites goes, 354 → 352,
  and service-desk and whatsapp leave the G2 core closure, 26 → 24).
- **Commit 2, the owner seam (`host/actionQueue/owner.ts`).** An owner covers
  listed kinds or every kind, and a fallback is used only when no owner covers
  the kind. The assistant registers `ensureAssistantAgent` for every kind, so
  attribution is unchanged with it in the build. The service desk registers a
  fallback for `servicedesk.reply` only: without the assistant a support reply is
  drafted with an empty `rosterId` and the persona "Service desk" (the Claude Code
  permission shape), no agentProfile policy applies (no agent acts), and it is
  decided and executed as before. A refusing owner is never bypassed by a
  fallback.
- **Commit 3, the eraser split.** The queue's leg of `eraseAssistantSubject`
  (redact and CANCEL) and its `assistantActions` export move to
  `host/actionQueue/erasure.ts` (`eraseActionQueueSubject` /
  `exportActionQueueSubject`), registered from the host eraser boot list
  (42 host erasers). The one cross-store link (an action drafted from the
  subject's commitment) arrives through a read-only source linker the assistant
  registers. `eraseAssistantSubject` still runs the leg through the host helper
  before it redacts the commitments that prove the link, so the order does not
  depend on registration order. The service-desk ticket hop
  (`eraseServiceDeskReplyDrafts`) moved with it.

Proof: `test/action-queue-owner-seam.test.ts`, `test/action-queue-erasure.test.ts`,
and the existing assistant, service-desk and erasure suites (imports re-pointed, no
assertion weakened).

## Implementation note — P5 Wave 2 (W2b3, part 2): assistant → `agents` (2026-12-17)

`assistant` leaves `core` (43 → 42) for the sellable `agents` bundle, after its S10
prerequisite (the pending-action queue in `host/actionQueue/`, #6880).

- **Toggle back (ADR 0820 §8.2), default ON.** It is `assistant`, tenant bucket,
  category Agents. That is today's runtime state (ADR 1106 D3.4). The id was never
  on `RETIRED_TOGGLE_IDS`, and the boot prune (`pruneOrphanedConfigs`) already
  deleted the old stored rows, so no stale override comes back.
- **Every lane resolves it (ADR 1106 D3.5).**
  - The 18 routes: `requireFeatureEnabled` in the shared wrapper, so each answers
    404 when off and gets the plan check when sold.
  - The six chat tools: `resolveFeatureAccess`, checked after the acting-user
    check.
  - `ctx.features.assistant`: the surface gate. Its always-on exemption is removed
    from the G2 ratchet.
  - The three perception loops: their chain-backed workflows carry the
    `assistant` featureId, so the run-start gate refuses a scheduled fire while the
    toggle is off and resumes when it is on. The job rows are not stamped. Stamping
    them would make a member-removed loop recoverable only by the feature (ADR 0815
    D4).
  - Not gated: deciding, EDITING and executing a draft already in the approvals
    inbox, and service-desk replies (their owner seam). Editing went through the
    toggle in the first cut of this PR, because the edit route
    (`PATCH /host/openwop-app/assistant/pending-actions/:id`) was an assistant route.
    Review-lane caught it: a workspace with the assistant off, unsold or out of the
    build got a 404 editing a support reply. The fix moved the route to host
    (`routes/actionQueueEdit.ts`). The path is unchanged, so the wire is stable and the
    frontend does not change. The support reply's payload lock moved with it, as the
    service desk's `registerActionEditRule`.
- **Frontend.** A new registry slot, `agentOverviewPanels`, mirrors
  `agentInstructionsPanels`. It is the agent-workspace slot SYNTHESIS S8 names
  `agentWorkspaceTabs`; the assistant contributes Overview panels, not a tab. The
  two panels and their capability gate (AST-UX-2) move to `features/assistant/`,
  loaded lazily. MEASURED: the new frontend descriptor took the entry 4 B over
  budget (#6880's head had 88 B of headroom). **The budget was not raised.** The
  shell's two roster calls were split out of `agents/rosterClient.ts` first, so the
  rest of that client left the entry chunk. The entry is now 130.7 kB gzip, with
  818 B of headroom.
- **S4 seed.** The Iris graph's demo data is its own `demo-assistant` seeder.
  It is the strategy feature's `demo-ops-planning` step 5, moved verbatim and run
  right after it. The seeder joins `enableToggles`, so seed coverage counts it.
- **G2 ledger.** `assistant`: `stays` → `moves`. The import-closure count and the
  core-closure count are unchanged (nothing outside the feature imports it now).
- **Billing.** The `agents` bundle is sellable, so a narrowed plan must list
  `assistant` on `OPENWOP_BILLING_PLAN_FEATURES.free` before this deploys.
- **Review note on #6880.** `subjectCommitmentIdsFor` now guards each commitment
  row (ADR 1237 P5): a malformed row fails alone, never the whole link walk.

Proof: `backend/typescript/test/core-shrink-w2-w2b3.test.ts`,
`frontend/react/src/agents/__tests__/workspaceOverviewPanels.test.tsx`, the moved
assistant tests, and `demo-ops-planning-seed.test.ts`.

## Implementation note — P5 Wave 3 (w3ch): channels → `team-collaboration` (2026-12-18)

SYNTHESIS.md §5 Wave 3 lists `channels → collaboration ← a chat-sidebar
contribution seam, setAgentLabelResolver → host (S10), scheduled-agent-chats
dependsOn, §8.2`. Assigned by the release manager (openwop-app-76) 2026-12-18. Core
shrinks by one (29 → 28).

- **The bundle is new here, and its id is `team-collaboration`, not
  `collaboration`.** SYNTHESIS §6 planned a `collaboration` bundle for orgs, collab
  and channels. That id is taken: `collaboration` is a registered feature (the
  realtime canvas co-editing service, toggle `realtime-collab`, default OFF), and
  `gen-distribution --check` refuses a bundle named after a feature it does not
  contain, because a manifest selecting it would get channels where it asked for
  co-editing. Adding that feature to the bundle is not the fix: its toggle id differs
  from its feature id (ADR 0820 §1 wants toggle ids) and it would put co-editing
  under a paywall nobody decided. So the bundle is `team-collaboration` (label
  "Collaboration", group `operations`), **sellable**, with `channels` alone. The
  Wave 1 record above put orgs standalone (collab is standalone too) because a
  sellable bundle is paywalled under a narrowed plan; moving them in is the
  follow-up that record describes, with the same free-plan step first. Not done here.
- **Seam 1, S10: the agent-label resolver is host code.** The `channels` feature
  registered the registry-backed `setAgentLabelResolver` at boot, and that resolver
  also serves non-channel display (the blog byline, handoff cards, channel-activity
  notifications). It is now the default in `host/subjectDisplay.ts`
  (`registryAgentLabels`); `setAgentLabelResolver` stays as an override. Behaviour
  is identical with channels present, and no longer degrades without it.
- **Seam 2: channel access predicates to `host/channelAccess.ts`.** The read and
  manage predicates over the core `type:'channel'` conversation (`getChannel`,
  `assertChannelManage`, `isChannelAgentMember`, `canAccessChannel`,
  `isChannelOwner`, `isChannelManager`, `mustGetChannel`) moved unchanged;
  `channelService.ts` re-exports them. scheduled-agent-chats imports the host module,
  so the `scheduled-agent-chats → channels` edge is gone (import-closure allowlist
  299 → 298). **No `dependsOn: ['channels']`:** it would disable-lock channels
  while scheduled chats are on and tie the agents bundle to the team-collaboration
  bundle, and nothing in the build needs it now. Instead the scheduled-chat
  CHANNEL routes ask the `channels` toggle (by id, not by import) after their own:
  404 when channels are off. The org-scoped schedule routes do not.
- **Seam 3, the chat: a gate, not a contribution slot.** The synthesis asked for a
  chat-sidebar contribution seam so that "core chat must not import channels".
  MEASURED on `ea7da16598`: core chat imports no module of `features/channels`
  (that package is two redirect routes). The channel UI is core chat code over a
  core conversation type: `chat/conversations/Channel*`, the roster, stream, submit
  and message-action hooks, wired into `ChatSidebar` and `TabSession` (composer,
  feed attribution, mentions, read-only reasons, the members pane that W2c already
  gave a `channelMemberPanels` slot), plus `client/channelsClient.ts`. Moving that
  behind a registry slot would rewrite the one chat's composer and feed wiring in
  two surfaces, with ~185 B of entry-chunk headroom. So, as w2a1 did for
  chat-export, the chat's entry points are gated on the feature id instead
  (`chat/chatFeatureGates.ts` `useChannelsShown`): the rail drops its Channels
  section and the New channel / Browse channels actions, `ChatSidebar` skips the
  role probe, and the Mentions dashboard tile moved from the host tile list to
  `features/channels/dashboardTiles.ts` (the S8 shape: owned by the feature, gated
  on its toggle, dropped with it from a distribution). Unlike `useChatFeatureUsable`, a still-loading or failed toggle read
  keeps the section, so a workspace with channels never sees it flash away on
  load. A build without the feature registers no toggle, which resolves off. The
  channel UI code still ships in every build (dormant); a real contribution slot
  is the follow-up if a distribution needs those bytes gone.
- **Toggle (ADR 0820 §8.2).** `channels` comes off `RETIRED_TOGGLE_IDS` and gets a
  default-ON `toggleDefault` (tenant bucket, category `Chat`), so every workspace
  keeps today's behaviour (ADR 1106 D3.4). `ACKNOWLEDGED_UNSEEDED` lists it: no demo
  seeder creates channels, and a seeded room would fabricate colleagues' messages.
- **Mover rules (ADR 1106 D3.5).** All 19 `/channels/*` routes already went through
  one `gate(req)` (a no-op since graduation); it now calls
  `requireFeatureEnabled` (404 when off, 403 when the plan lacks it). The
  `openwop:channels.list` tool returns a typed `feature_disabled` via
  `resolveFeatureAccess`. Unconditional: the membership-loss cascade (hygiene on
  core conversation rows) and the channel turn-workflow registration.
- **Two more lanes, closed on review (#6960, 2026-12-18).** The first push left
  both as recorded gaps; the review blocked on them.
  - **A scheduled chat bound to a channel.** Its job carries `featureId:
    'scheduled-agent-chats'`, so the daemon's feature check never asked channels.
    `scheduledChatFireRefusal` now resolves `channels` (toggle and plan, for the
    job's tenant, by id) when the target conversation is a channel, and answers
    `target-refused` before a run starts: no model call, no message, the job stays
    armed and fires again once channels is back on. A failed read refuses, like the
    daemon's own check.
  - **A `?conversation=<channelId>` deep link.** Both chat shells (`ChatSidebar`,
    `TabChatDeck`) open a deep-linked conversation only through
    `chatFeatureGates.deepLinkOpenable`, which refuses a channel while
    `useChannelsShown` is false. The link then waits exactly as it does for an id
    that is not in the list, and opens once channels are shown. A loading or failed
    toggle read keeps it openable, the same rule as the rail.
- **Billing.** Sellable. Before this deploys to a host whose
  `OPENWOP_BILLING_PLAN_FEATURES` names a `free` list, add `channels` to it
  (ADR 1106 D3.5 §6 deploy order), or every free workspace loses channels.
- **No wire change, no RFC.** All routes are `/host/openwop-app/*` host extensions.
- **Proof:** `backend/typescript/test/core-shrink-w3-channels-seams.test.ts` (seams and catalog, no app boot), `backend/typescript/test/core-shrink-w3-channels.test.ts` (route, tool and scheduled-fire lanes), `frontend/react/src/chat/__tests__/channelsGate.test.tsx` (rail, deep link, role probe, tile).


## Implementation note — P5 Wave 4 (w4c): conversation-tools folds into host (2026-12-19)

**Decision U12 (user, 2026-12-19, session openwop-app-76):** an id whose code must
stay may be folded into host, starting with conversation-tools. WAVE4-CANDIDATES §1
row 5.

**This is a RELABEL, not a cut. No code leaves any build, slim or stock.** Core's
count drops by one (the id is no longer a feature), and the bytes do not move out of
any distribution. The routes are the one chat's held-call approval plumbing: the
held-call card and the composer's tool control call them in every build, so they
can never leave one.

- **What moved.** `features/conversation-tools/routes.ts` became
  `routes/conversationTools.ts`, with only its import paths and header changed. The
  feature's `registerRoutes` body (the routes plus the `onConversationDeleted`
  cascade over the approval ledger, ADR 0834 D6) became the last `ROUTE_MODULES`
  entry, `conversationTools`, in `routes/registerAllRoutes.ts`. Last, so it still
  registers after every other host route module, as it did as a feature. The cascade
  keeps its hook key `conversation-tools`. `features/conversation-tools/feature.ts`
  is deleted, and the feature leaves `BACKEND_FEATURES` and `bundles.json` core.
- **What did not move.** The approval ledger, scope resolver and stamp were already
  host (`host/conversationTools/`, S10), and their eraser and exporter were already
  registered by the host boot list, so the host eraser total stays 44. The frontend
  was already host (`src/conversationTools/`) and is untouched. The data catalog still
  names the ledger's owner `conversation-tools`, because that string is a field of
  the catalog's response, and this change keeps every response as it was.
- **The shim stays.** `features/conversation-tools/approvalLedger.ts` keeps re-exporting
  the host ledger, because CasaVoga's `adopter/features/casavoga-boards` and its tests
  import that path. It holds no code and registers nothing. The new test pins that it
  exports every runtime value of the host module, as the same objects.
- **No route, response or event changed.** The four routes keep their method, path,
  gates and handler bodies. Proof: the existing route tests, unchanged except one
  import path (`conversation-tools-route`, `adr0834-fw2d1-argument-bound-approvals`,
  `adr0834-chanf17-revoke-and-channel-ttl`, `adr1156-held-call-card`,
  `adr1185-iso10-cross-tenant-routes`), plus a parity test,
  `backend/typescript/test/core-shrink-w4-conversation-tools-fold.test.ts`: the exact
  route table, an owner round trip with exact bodies and error envelopes, the
  cascade, and the shim's exports. The routes emit no events.
- **Toggle.** None (always-on since ADR 0134). `conversation-tools` STAYS in
  `RETIRED_TOGGLE_IDS`, so any stale override from before graduation is still
  deleted at boot.
- **Ledgers.** `core-reachability.ledger.json` `unreachableCore`: the entry flips
  `stays` → `moves`, citing U12, kept as the record that authorised the exit. Both
  measured lists are unchanged (coreClosure 26), so no ceiling record is appended.
  The import-closure allowlist had no entry for it (300, unchanged).
- **Review lane.** `scripts/lib/risk-rules.mjs` classed the old path
  (`features/conversation-tools/`) as the approval gate. The moved file is added to
  that rule (`routes/conversationTools.ts`), and `scripts/test-review-lane.mjs` pins
  it, so the fold does not turn approval-gate changes low-risk.
- **`no-sales`:** unchanged. Host code ships in every distribution.
- **No wire change, no RFC.** `/host/openwop-app/*` host extensions only.
## Implementation note — P5 Wave 4 (w4a): operations and data-health → `operator-console`, developer-tools → standalone, multi-tab-chat → `chat-extras` (2026-12-19)

**Decisions (the user, 2026-12-19, session openwop-app-76; recorded here):**
- **U8:** `operations` and `data-health` join the non-sellable `operator-console`
  grouping. The data-health alerts endpoint keeps working for every app that
  includes the grouping.
- **U9:** `developer-tools` goes standalone; `multi-tab-chat` joins the non-sellable
  `chat-extras` grouping. Without multi-tab-chat a build falls back to the
  single-session chat shell. This answers Q19.

Core shrinks by four (28 → 24). All four targets are non-sellable or standalone, so
**no `OPENWOP_BILLING_PLAN_FEATURES` line is needed**.

- **The seam: each routed feature owns its pages.** The core manifest
  (`frontend/react/src/chrome/features.tsx`) mounted `/operations`,
  `/operations/webhooks`, `/data-health` and `/data-catalog` directly, so every build
  shipped them. Each now comes from a `FrontendFeature`
  (`features/operations/routes.tsx`, `features/data-health/routes.tsx`) in the
  frontend registry, with the same paths, tiers, nav groups, order and
  `superadminOnly`. The operations pages already lived in `features/operations/`.
  The data-health pages stay in `src/settings/`, and only the feature entry
  reaches them (moving them would churn the qualification ratchets and sabotage
  patches that name those paths, for no change in what a build ships). The nav
  strings stay in the host `nav` namespace.
- **No seam was needed for the other two.** developer-tools and multi-tab-chat are
  route-less toggles that the shell reads by id only (`useFeatureAccess`). The
  multi-tab deck's code stays in core chat (`chat/tabDeck`, lazy), so this move
  cuts no bytes; it changes what a slim build's chat looks like. In a build without
  the id, the backend registers no toggle, the assignments never name it,
  `useFeatureAccess` returns the off fallback, and `ChatTab` renders `ChatSidebar`.
  Absent developer-tools hides the network and envelope inspectors (the safe
  direction).
- **Toggles: unchanged (ADR 1106 D3.4).** operations keeps its toggle (default
  OFF), developer-tools its demo-aware default, multi-tab-chat its default ON.
  data-health stays always-on: it may leave core only into a non-sellable or
  standalone placement, and it does (U1, `gen-distribution.mjs`).
- **Mover rules (ADR 1106 D3.5), operations.** The org-scoped webhook summary
  (`authorizeOrgScope`) and the compensation routes already answer 404 naming the
  feature while the toggle is off. The superadmin reads and the two write actions
  are deliberately NOT toggle-gated (ADR 0395 D3: the toggle switches the surface,
  never the auth boundary), and `scripts/preflight-deploy.sh` reads
  `/operations/profile-census` from outside the UI. Gating them now would change
  today's behaviour, so this move does not. An excluded build drops them all.
- **data-health alerts (U8).** The alerts subtree
  (`/host/openwop-app/data-health/alerts`, public, token-only) is declared by the
  feature's `publicPaths`, so it ships exactly where data-health does. A
  distribution without `operator-console` has no alerts endpoint: the notifier
  (`scripts/alert-notify.mjs`), the Azure pass driver (`deploy/azure/alerts.bicep`)
  and the GCP/Compose packs then page `notifier.backend-unreachable` or fail their
  pass. DEPLOY.md says so under "White-label distributions". The stock and default
  builds keep the grouping.
- **Catalog and ledgers.** bundles.json: the four leave `core`; `operator-console`
  gains operations and data-health, `chat-extras` gains multi-tab-chat;
  developer-tools is in no bundle. `scripts/core-reachability.ledger.json`: all four
  flip `stays → moves`, citing U8 or U9. Measured after the move: core closure 26 and
  import closure 300 (both unchanged, so no ceiling record), unreachableCore
  unchanged in size (entries flip, none leave). auditCore drops developer-tools and
  data-health. FEATURE-DEPENDENCIES is unchanged (`gen-feature-deps --check` green).
- **Fork manifests.** `distributions/no-sales.json` (include-mode proof:
  commerce, crm, monetization, consent) does not list them, so it drops all four,
  as it already drops the W1b consoles. That is right for a proof distribution, and
  the new test pins it. `slim-proof` is exclude-mode and keeps them.
- **Tests adjusted, not loosened.** `core-shrink-w1-operator-consoles.test.ts`
  pinned the whole `operator-console` list; it now asserts the three W1b members
  (the new test pins the two W4 members). `core-reachability.test.ts` used
  data-health as an always-on `stays` probe; the probe is now proposals (the same
  shape).
- **No wire change, no RFC.** All routes are `/host/openwop-app/*` host extensions.
- **Proof:** `backend/typescript/test/core-shrink-w4-w4a.test.ts` (catalog, seam,
  build scope, billing, ledger; no app boot), `backend/typescript/test/core-shrink-w4-w4a-http.test.ts`
  (stock build serves the consoles and the alerts token; operations OFF 404s the
  compensation routes; an excluded build 404s every route, the alerts subtree is no
  longer public, the four toggles are unknown), and
  `frontend/react/src/chat/__tests__/ChatTab.multiTabAbsent.test.tsx` (no
  multi-tab-chat in the assignments → `ChatSidebar`, with a positive control).
## Decision note — U13 (2026-12-19, user, session 76): split intent-ledger

Asked in `WAVE4-CANDIDATES.md` §3 as "intent-ledger: split it (store and enforcement
stay host, so stored ledgers keep restricting; drafting UI, routes and agent tool →
`chat-extras`)?". **Answer: yes.** A mission someone approved must keep restricting
the assistant's tools in a build that leaves the product out, and while a workspace
has it switched off. That makes the split fail-safe for live data. The host eraser
total goes 44 → 45.

## Implementation note — P5 Wave 4 (w4b): intent-ledger, store and enforcement → host, product → `chat-extras` (2026-12-19)

Implements U13. Assigned by the release manager (openwop-app-76) 2026-12-19. Core
shrinks by one. Three commits: the host seam, the slot extension, the move.

- **Seam 1 (S10 shape): the store is host.** `features/intent-ledger/ledgerStore.ts`,
  `ledgerProjection.ts` and `types.ts` moved unchanged to `host/intentLedger/store.ts`,
  `projection.ts` and `types.ts`. Same namespace (`intent-ledger:ledgers`), keys and CAS
  rules. The data catalog's owner stays `intent-ledger`, as the conversation-tools
  approval ledger's did: a `host` owner is outside the ADR 1227 business-export
  accounting, where these rows are still export debt. `host/conversationToolScope.ts` (the
  one tool gate, chat and voice) was the only host importer of the package and now
  imports the host store, so no host module imports `features/intent-ledger`. The
  gate itself did not change: an approved mission narrows to `allowed` minus
  `forbidden` with `requireApproval` held, an expired one (or one past its TTL) leaves
  nothing to act with.
- **The eraser moved with the store.** `registerIntentLedgerErasure` (eraser
  `eraseIntentLedgerSubject` and its ADR 1170 exporter) registers from the host boot
  list `host/hostSubjectErasers.ts`, not the feature's boot. `adr0464-host-subject-erasure`
  pins 45 and names it. The retention purger was already registered at the store's
  module load, which every build reaches through the gate. The conversation-delete
  cleanup is a direct call in `host/conversationCascade.ts`, like the other host
  sidecars, instead of an `onConversationDeleted` registration from the feature.
- **Host ratchets that moved with it.** `subject-erasure-coverage` now classifies
  `intent-ledger:ledgers` as a host store (its eraser, unchanged), and the ADR 1176
  host→feature import fixture drops `host/conversationToolScope.ts`.
- **Seam 2: the chat-header slot gets the conversation.** The #6840
  `chatHeaderActions` slot rendered self-contained buttons with no session context
  (the reason w2a1 kept chat-export's items in the menu). `render` now receives a
  `ChatHeaderActionContext` (session id, whether it has turns, the last user message).
  An action may also declare a `menu` form (`label`, `when`, a lazy `Dialog`), which
  the multi-tab deck lists in each tab's ⋯ menu through `useChatHeaderMenuActions`:
  the deck has no header, and the Mission entry lived in that menu. The run deck's
  button ignores the new argument. No UX change.
- **The move.** Backend: routes, agent tools, reckoning and draft inheritance stay in
  `features/intent-ledger`. Frontend: `src/intentLedger/` moved to
  `src/features/intent-ledger/` (its i18n namespace becomes `intent-ledger`, lazily
  loaded), with a `FrontendFeature` whose lazy extensions declare the header button
  and the deck menu entry. `ChatHeader` and `TabSession` no longer import it; the
  `chat` catalog's `mission`/`missionTitle` keys went with it.
- **Toggle (ADR 0820 §8.2).** The id was in `RETIRED_TOGGLE_IDS` (always-on since the
  2026-06-24 graduation) and comes off it, with a default-ON tenant toggle (category
  `Chat`), so every workspace keeps today's behaviour (ADR 1106 D3.4).
  `ACKNOWLEDGED_UNSEEDED` lists it: a seeded mission would fabricate an approval and
  silently restrict a demo chat.
- **Mover rules (ADR 1106 D3.5).** Every route calls `requireFeatureEnabled` first
  (404 naming the feature); `openwop:intent-ledger.get` and `.draft-contract` resolve
  `resolveFeatureAccess` and return a typed `feature_disabled`; the button and menu
  entry hide. **The gate does not read the toggle, on purpose:** OFF must never hand
  the agent back tools an approved mission withheld.
- **Catalog and ledgers.** `bundles.json`: the id leaves `core` for `chat-extras`
  (non-sellable, U7). No `OPENWOP_BILLING_PLAN_FEATURES` change. The import-closure
  allowlist drops it from `auditCore` and its one site (`host/conversationToolScope.ts`),
  300 → 299. It had no `core-reachability.ledger.json` record: the boot edge was the
  host gate's import, so it was entry-reachable until seam 1 cut it, and with a toggle
  it is not an always-on mover.
- **Proof distribution `no-sales`.** Include-mode, it does not list `chat-extras`, so
  it now drops the product half. That is correct for the proof, and safe: the store,
  gate, eraser and cascade are host and ship in it.
- **No wire change, no RFC.** All routes are `/host/openwop-app/*` host extensions.
- **Proof:** `backend/typescript/test/core-shrink-w4-intent-ledger-seam.test.ts`
  (seam 1, with the feature never booted: no host import of the package; approved,
  expired and TTL-out missions enforced, draft and rejected not; the host list alone
  erases, tenant-scoped; the cascade deletes), `core-shrink-w4-intent-ledger.test.ts`
  (catalog, un-retirement, build scope over both trees, include manifests),
  `core-shrink-w4-intent-ledger-lanes.test.ts` (default ON serves; OFF for one
  workspace: seven routes 404, both tools `feature_disabled`, another workspace serves;
  an approved mission still narrows while OFF and in a build with the feature cut),
  `frontend/react/src/chat/__tests__/chatHeaderFeatureActions.test.tsx` (seam 2).
## Implementation note — P5 Wave 4 (w4c): walkthroughs (product half) → standalone (2026-12-19)

**Decision U14 (user, 2026-12-19, session openwop-app-76):** walkthroughs' product
half leaves core as a standalone feature. The retired-workflow-id constant goes to
host, the demo seeder into the feature, and the walkthrough engine stays host.
WAVE4-CANDIDATES §1 row 7. Core shrinks by one.

- **Seam 1: the retired-chain map is host code.** `RETIRED_CHAIN_ALIASES` and the two
  Campaign Studio ids it maps moved from `features/walkthroughs/walkthroughIds.ts` to
  the leaf `host/retiredChainAliases.ts`. `host/seedWorkflows.ts` and
  `routes/workflows.ts` import it from there, and the feature re-exports the same
  objects. A build without walkthroughs still hides and refuses the retired id,
  because the runs that carry it are still in storage.
- **Seam 2: the demo seed rides the feature (ADR 1031, the #6841 shape).**
  `host/demoWalkthroughsSeed.ts` moved to `features/walkthroughs/demoSeed.ts`, and
  the `demo-walkthroughs` seeder to `features/walkthroughs/exampleData.ts`, contributed
  on `walkthroughsFeature.demo.seeders`. The `walkthroughs` demo toggle moved from the
  host `DEMO_FEATURE_TOGGLE_IDS` to `demo.enableToggles`. Same id, copy, logger name
  and seed order (`EXAMPLE_DATA_SEED_ORDER` is unchanged).
- **Seam 3: the step nodes are engine, so host.** The analysis read
  `ui.walkthrough.*` as "already host-registered", but MEASURED on `bba90ef223` the
  feature's `registerRoutes` registered them. Without a move, a build that leaves the
  feature out could not replay or fork a stored walkthrough or tutorial run. So
  `walkthroughNodes.ts` moved to `host/walkthroughNodes.ts` and the boot node list
  (`bootstrap/nodes.ts` `ensureNodesRegistered`) registers it. The node set is the
  same in every build that had the feature, since the feature registered them
  regardless of its toggle.
- **Seam 4: the page is the feature's own registry entry.** `/walkthroughs` was a
  route in the core `chrome/features.tsx` manifest. `WalkthroughsPage.tsx` moved to
  `frontend/react/src/features/walkthroughs/` and is routed by a new
  `walkthroughsFeature` (`features/walkthroughs/routes.tsx`, lazy). Path, tier, nav
  group, label, icon, hint and `featureId` are unchanged, and the nav order too: the
  only other item in "Learning & support" is tutorials, which carries an explicit
  order. The engine stays in `src/walkthroughs/` (player, overlay, recorder, action
  registry, bus, the `walkthroughs` i18n namespace), because tutorials and the
  manual-test runner drive it.
- **Toggle: unchanged.** Default OFF, tenant bucket, category Platform (ADR 1106
  D3.4: today's runtime state). The three routes already called
  `requireFeatureEnabled`, the surface is toggle-gated by id, and the nav entry
  carries `featureId`. What stays unconditional is unchanged too: the progress
  eraser and exporter (on import of `progressStore.ts`), and the node and chain
  registrations.
- **Placement: standalone, not sellable.** In no bundle and no grouping, like
  tutorials. A standalone feature is never plan-gated, so no
  `OPENWOP_BILLING_PLAN_FEATURES` line is needed.
- **Ledgers.** Import-closure allowlist: walkthroughs leaves `auditCore`, its three
  sites are gone, ceilingHistory 300 → 297. The core-reachability ledger needs no
  entry: walkthroughs has a toggle, so the always-on rule does not apply, and the
  measured lists are unchanged (coreClosure 26).
- **`no-sales`** now drops walkthroughs (excluded: BE 93 → 94, FE 69 → 70). That is correct for
  that proof distribution, which ships only core plus three groupings and consent;
  the walkthrough engine it would need stays host.
- **Host eraser total unchanged (44):** the progress store's eraser was always the
  feature's.
- **No wire change, no RFC.** All routes are `/host/openwop-app/*` host extensions.
- **Proof:** `backend/typescript/test/core-shrink-w4-walkthroughs.test.ts` (catalog,
  importer scan over both trees, the host map, the seeder, generated registries,
  the boot node list, and the toggle gate on every route with a positive control,
  without importing the feature index).

## Decision note — the checks are fork-aware (2026-12-20, release manager session 76)

**Why.** The core-shrink checks ship in the white-label bundle, so every fork runs
them on its own tree. A clean KickTodo sync of `6fd507557c` went red on 27 of 119
tests in 9 files (`kicktodo-1b`, `.git/probes/core-review/FORK-BREAKAGE.md`), in
five shapes: (1) G4 made a fork's `default` non-exempt, and the only fix open to the
fork was editing upstream's `default.json`, which upstream pins as `exclude: []`;
(2) "reads as upstream" asserted `forkSignal(REPO)` equals `[]`; (3) and (4)
upstream's proof manifests (`no-sales`, `slim-proof`, a test's temp manifest)
checked the fork's adopter code in the dependsOn and import closures; (5) the seed
composition pinned upstream's exact list.

**Decided (the release manager's brief; upstream behaviour unchanged):**

- **Fork overlay for `default`.** `distributions/adopter/default-exclude.json`,
  `{ "exclude": { "<id>": "<why>" } }`, adopter-owned. `distributions/adopter/`
  joins `ADOPTER_SIGNAL_PATHS` and `build-whitelabel-zip.sh` `ADOPTER_PATHS`, so
  upstream can never ship it and a sync never overwrites it. Only `default` reads
  it, and only **steward-only** ids are allowed (any other slimming is the
  adopter's own manifest's job). A malformed file or a non-steward-only id fails
  closed. The backend `build.mjs` and the frontend `vite.config.ts` substitute the
  generated registry for `default` when the file exists, so the exclusion is real
  in the fork's default build, not just in the check. (A Docker build context
  without the repo root still builds the full registry, as every distribution
  there already does.) The G4 error for `default` now names the overlay.
  Considered and rejected: a `forkDefaultExcludes` field in
  `packs/.adopter-manifest.json` (a generated pack attestation, not distribution
  data; CasaVoga has none) and `distributions/<adopter>.default-exclude.json`
  (every `distributions/*.json` walk reads it as a manifest).
- **`proofOnly` covers both closures.** ADR 1031 P3 skipped only the adopter half
  of the dependsOn closure, so the import closure still scanned `src/adopter/**`.
  A `proofOnly` manifest now drops adopter edges from the import closure too.
  `no-sales` is marked `proofOnly` (it is upstream's include-mode proof and has no
  shipped-feature ledger), and the temp manifests in the touched tests carry it.
  An adopter's OWN manifest keeps both closures. The witness is
  the "a fake fork" blocks in `core-shrink-g4-steward-only.test.ts`. The guard is `proofOnly`, not the fork
  signal: an upstream proof is never about adopter code, fork or not, and in
  openwop-app there is no adopter code, so nothing changes upstream.
- **Manifest walks skip fork data files.** `committedManifestNames()` leaves out
  `bundles.json`, `upstream-core.json` and `core-delta.json`. Before this, the
  `--check` walk and `check-feature-import-boundary` read a fork's release stamp as
  a manifest and threw.
- **Tests.** `test/helpers/forkAware.ts`: "default generates nothing" becomes "a
  fork's default drops exactly its overlay ids"; "reads as upstream" becomes "the
  evidence is exactly the adopter paths present"; and g5 runs G5 on the fork's own
  stamp and delta. Seed composition is split into upstream (must equal the pin),
  adopter-owned extras, and strays (must be empty). On upstream each one makes
  exactly the old assertion.
- **`scripts/adopter-check.sh` stays in the fork signal.** The report said upstream
  ships it. It does not: upstream ships `scripts/lib/adopter-check.sh`, and
  `test-adopter-check.sh` asserts openwop-app tracks no `scripts/adopter-check.sh`.
  KickTodo's copy is its own (ADR 1210 D2).
- **Not done:** moving `offVia` out of `features/manual-tests` (optional in the
  brief, a frontend move); KickTodo's local copy keeps working.
- **Measured on KickTodo (read-only).** `sync/openwop-app-6fd507557c` @ `d51ce4eac`
  was copied with `git archive` into a scratch directory, and the 9 files were run
  there. As synced: 27 of 119 fail, the same 27 the report lists. With this change
  applied and the adopter's own `distributions/adopter/default-exclude.json`
  (`manual-tests`) added: 0 of 120 fail (the extra test is the new pure seed-split
  case). The overlay is the one adopter-side step. KickTodo itself was not
  modified.

**CORRECTED 2026-12-20 (#7146 review, local/review = failure at `8fa1bd7c81`):**

- **Upstream needs exact pins of its own.** The shipped helpers decide "fork" from
  the fork signal and then check against that same signal. So if upstream
  committed an overlay, every one of them would flip to fork mode and stay green,
  while `build.mjs` and `vite.config.ts` slimmed upstream's default. The exact
  pins (`forkSignal(REPO)` is `[]`, and `loadForkDefaultExcludes()` is `null`)
  now live in `backend/typescript/test/steward/steward-lane-ratchet.test.ts`. The
  white-label zip strips that lane, so forks never run these pins and upstream
  always does. Sabotage-witnessed by committing the overlay.
- **A fork never builds a `proofOnly` manifest.** Otherwise a fork could mark its
  own product manifest `proofOnly` and skip both closures for its adopter code.
  `refuseForkProofBuild()` runs on every build path: the generator's write mode
  (which backend `build.mjs` and the frontend `prebuild` run) and
  `vite.config.ts`. It throws when the manifest is `proofOnly` and the tree shows
  a fork signal. `generate()` itself still accepts proofs, because the tests run
  them, and upstream still builds slim-proof (`npm run ci:distribution`).
- **The overlay refuses an id that is still in core** (in `core`, or carrying
  `stewardOnly[id].inCore`). Core is never excludable.
- **Docker limit.** A Docker build whose context has no repo root (`backend/`
  only, as the Cloud Run image is built) has neither the generator nor the
  overlay, so it builds the full registry and ignores the overlay. This affects
  forks only: upstream has no overlay. Such a build already refuses every named
  distribution for the same reason. A fork that needs the exclusion in its image
  must build with the repo root in the context. Making the overlay reach a
  backend-only context would mean copying `distributions/` and the generator
  into it, which is a Dockerfile change and out of scope here.

**FOLLOW-UP 2026-12-20 (KickTodo `fcee35934`, synced from `d085bf5ff4` with the overlay):**
the remaining fork-only reds, each fixed without changing upstream behaviour.

- **The fake-fork cases inherited the real tree's fork files when run IN a fork.**
  KickTodo's own `scripts/adopter-check.sh` made the signal four paths, and its
  `distributions/kicktodo.json` was walked as a manifest and failed on the fixture's
  dependency. The scratch copy is now built from upstream-only content: every
  `ADOPTER_SIGNAL_PATHS` entry, any `<dir>/upstream.json` pin, the stamp and delta,
  `distributions/deployed/`, and every non-upstream `distributions/*.json` are removed
  before the fixture is added. A precondition case asserts the copy reads as upstream.
- **Importer scans read the generated registries.** A fork's default build now writes
  the gitignored `index.distribution.ts` and `registry.distribution.ts` (the overlay).
  The W1, W1b and W4a "nothing but the registries imports it" scans counted them as
  importers. They are the registry, filtered, so these scans now skip
  `*.distribution.ts(x)`. Upstream had the same latent red after any named-distribution
  build.
- **`check-unwrapped-buttons` walked `src/adopter/`** (ADR 1031 P3). It now skips the
  top-level `src/adopter`. MEASURED: upstream `origin/main` @ `b17eee8f18` counts 250,
  and `d085bf5ff4` counts 250; KickTodo's tree with `src/adopter` skipped counts 250,
  and its adopter tree alone counts 8. So 258 was 250 upstream plus 8 adopter, not 251
  plus 7. No upstream PR went over the baseline, and the baseline is not raised.
- **The brand-baseline lock is adopter-owned** (ADR 1210 decision note of the same
  date). It is `frontend/react/e2e/brand-snapshots/pinned-baselines.lock.json`, and
  `frontend/react/e2e/brand-snapshots` joins the fork signal and the zip's refusal
  list.

**FOLLOW-UP 2026-12-20, part 2 (KickTodo `19fe5a0c2`): one first-party walk for every
count ratchet.** Fixing the forks one ratchet at a time was whack-a-mole. After #7163,
KickTodo's next red was `check-failed-read-sentinels`: 41 against a baseline of 37,
of which 10 were adopter sites and upstream's were 31.

- **The fix is one shared walk.** `frontend/react/scripts/lib/firstPartyFiles.mjs`
  skips only the top-level `src/adopter` (ADR 1031 P3).
- **Every count ratchet in `frontend/react/scripts/check-*.mjs` that walks `src/`
  now uses it.** There are 11: `breakpoints`, `failed-read-sentinels`,
  `failure-card-announce`, `failure-card-recovery`, `inline-styles`, `live-regions`,
  `notice-announce`, `silent-write-failures`, `spacing-literals`,
  `typography-literals` and `unwrapped-buttons`.
- **Upstream output is unchanged.** Every one of the 11 prints byte-identical output
  before and after on `origin/main`.
- **Ten whole-build gates keep reading adopter code, by design.** Each holds an
  invariant at zero, or resolves references across the tree: `aria-prohibited`,
  `classnames`, `color-mix-space`, `css-tokens`, `i18n`, `inert-mocks`,
  `legacy-aliases`, `nav-destination-orphans`, `orphan-classes` and
  `tsx-color-literals`.
- **A guard holds the line.** `scripts/__tests__/gates.test.ts` refuses a new
  `check-*.mjs` that walks `src/` without the helper unless it is listed among those
  ten with its reason. A listed gate that grows a baseline is refused too.
- **No backend or root script ratchet walks an adopter directory with a count.**
  `scripts/check-entry-guard.mjs` is a zero gate and keeps covering adopter code.

**FOLLOW-UP 2026-12-20, part 3 (KickTodo full gate, kicktodo#201 at `9c546ec67`): the
backend test sweep.** About 22 backend files were red on the fork, in the same classes
as before, in tests #7146 and #7163 never touched. This fixes them as a sweep, not file
by file:

- **Shared helpers** in `backend/typescript/test/helpers/forkAware.ts`:
  - `firstPartySources` is the one U1 importer walk. It treats the generated
    `*.distribution.ts(x)` registries as registries, which a fork's build rewrites on
    every run because of the overlay. It also skips the top-level `src/adopter`.
  - `proofManifest` makes every temp manifest a proof.
  - `forkSafeExclude` builds q5's deployable manifest so that it keeps what the fork's
    code needs.
  - `expectAdvertCovers` makes the S6 snapshot assert "upstream ⊆ fork" on a fork.
  - `HAS_STEWARD_LANE` lets the warm-pool hand list skip steward files only in a
    stripped bundle.
- **Coverage:** 18 core-shrink files use these helpers, and every raw "default
  generates nothing" assertion goes through `expectStockDefault`. On upstream each
  makes exactly its old assertion.
- **Guards:**
  - g4 has a run-order fake-fork case: generate first, then run the U1 scan.
  - g4 also has a guard that refuses the old patterns anywhere in backend tests: a raw
    default assertion, a hand-rolled `sources()` walker in a distribution test, and a
    temp manifest that is neither `proofManifest` nor `forkSafeExclude`.
- **Not fork gaps: upstream main is red on three tests on a clean checkout.** Measured
  at `1689b77ece` and still red at `06c5879ebe`:
  - `bundle-gating-invariant`: data-health's routes gate through `requireSuperadmin`,
    which is not in the gate-helper pattern;
  - `feature-toggle-access-ratchet` and `idempotency-lane-tripwire`:
    `host/dsarDueNotify.ts` (#7149) is in neither allowlist.

  They need their owners' decisions, because both allowlists are no-growth, and are left
  to them.
