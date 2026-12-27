# ADR 1237 — Proofline: CI in seconds

Status: Accepted (E1–E3 measured; P5 groundwork in progress — the kit lane, rules 1–5 and the org probe are implemented)

Design doc: https://claude.ai/artifact/FPV9oAfEERVi7s1keGnymN

## Decision (summary)

Replace "re-run most of the suite per gate" with proofs keyed by exactly what each
test depended on:

1. **Warm image** — start the backend once per tree (V8 start-up snapshot, or a
   warm worker that resets registries/storage per file).
2. **Start-up as data** — footprints split at the end of start-up; start-up emits a
   host manifest (stores, routes, erasers/exporters, features, pack pins, settings);
   tests depend on the manifest entries they read plus post-start-up functions.
3. **Proof store** — content-addressed verdicts shared across machines and adopter repos.
4. **Conformance kit** — whole-app rule tests become manifest checks + generated probes.
5. **Speculative prover** — the Tracegate daemon proves READY heads and train mixes ahead.

Safety: no tree merges unproven; a full uncached run at least daily; 5–20% random
audit of reused proofs; a miss is a P0 recorder bug; every kit rule has a sabotage witness.

> **ADDED 2026-12-19 (P2 leak sweep, branch `tests/fast-boot`): every warm-eligible
> backend file has now run warm, and every leak found is fixed or routed cold.**
> Method: warm runs with only the FILE order shuffled (`--sequence.shuffle.files`),
> then a cold, unshuffled re-run of each failing file alone. A first sample also
> shuffled the cases inside each file, which exposed six case-order bugs that are not
> warm leaks (they fail cold under the same seed); those were fixed in their tests too.
> Coverage: a 400-file sample, a second 410-file sample, then six batches over every
> remaining warm-eligible file: 3,165 files and 27,373 tests warm in all.
>
> | Warm leaks found | Fixed in the test (existing helper) | Victim routed cold (`cold-files.txt`) | Product change | Cured by routing its polluters cold |
> | --- | --- | --- | --- | --- |
> | 15 | 4: form-content-packs, adr1215-upgrade-fixtures, adr1242-alerting-check, adr0889-evals-run-suite-node | 9: files that assert what is registered or booted in THIS process (core-shrink-w4, core-shrink-w2-w2b3, adr1238-dispatch-floor, sharing-resolver-registry, account-delete, q5-shipped-eraser-retention, dashboard-layout-route, adr1223-lock-fence-teardown, job-search-data-integrity) | 1: order-concurrent-writes. `registerSubjectEraser` now replaces an inline eraser re-created by a second boot (same name and source) instead of appending it; every registration site is a single function, none from a factory | 1: sharing-erasure-retention |
>
> Separately, 6 case-order bugs (not warm leaks) were fixed in their tests: action-queue-owner-seam, issue5897-deferred-ai-config, adr0962-p2-budget-change, sharing-erasure-retention, adr1036-job-search-surface-floor, adr1154-p1-campaign-records.
>
> The 15 polluters are the test files that call `__resetSubjectErasers()` or
> `__resetRetentionPurgers()`. Modules fill those registries once, at first import;
> in a warm worker they never import again, so every later file in the worker ran
> without them. Routing the emptiers cold closes the class instead of chasing its
> victims. No assertion was changed or removed; each fix was seen red, then green.
>
> **MEASURED, same 300 random files, 3 workers, back to back on MacBook-Pro-4
> (load ~8):** cold 544 s, warm 190 s (2.9x), 300/300 passed both ways. This is the
> Level 1 figure the plan above predicted (2.5–3x). Level 2 (boot-warm) is still
> what ≥ 5x needs.
>
> **What this does NOT change:** every gate lane is still forced cold (`ci.sh`), and
> the A/B stays in report mode. Two things stand between this and a warm gate:
> (1) the nightly A/B must show a FULL warm lane with no P0 at origin/main (this
> sweep ran one shuffle seed per file, on a branch); (2) the user decision behind
> "cold is the default" (B, 2026-12-09) has to be reversed by the user: it was a
> decision, not only a leak count. Warm footprints are NOT a blocker. *(CORRECTED the
> same day, before merge: the first draft of this note said they were unsound. They
> are a superset by design: `tracegate-recorder.mjs` folds everything earlier files in
> the worker loaded, ran and read into each warm file's footprint (`st.cum`), and
> stops recording for the rest of the worker when an earlier file did not finish
> (`cumBroken`); landed with #6690.)*
>
> **DECIDED 2026-12-19 (user, reversing B for the gate): the gate's backend lanes run
> WARM, right away, in the same PR as the leak fixes (#7110).** Asked whether to wait
> for a clean nightly A/B on main first, the user chose "Yes, right away". So the train
> that lands #7110 is itself the first full warm lane. `scripts/ci.sh` forces the pool
> (warm by default, cold only when the A/B runs in the gate, which needs a cold
> baseline). The daemon's nightly A/B (cold then warm, report mode) stays as the
> standing guard. `vitest.config.ts` still defaults to cold, so local runs are
> unchanged. Not yet measured: the gate's own wall time. A warm worker turns on the
> start-up phase recording (`phasesByDefault`, the user's 2026-12-08 condition, about
> +12.5 %), and the 2.9x above was measured without recording.
>
> **UPDATED 2026-12-20 (polluter hunt, user decision "keep warm, hunt polluters").**
> The first full warm run at `main` after #7110 found 16 more files that fail only
> warm. #7173 routed them cold the same day. The user chose to keep the gate warm and
> fix them at the source. For each victim the polluter was found by running candidate
> files and then the victim in one warm worker (`--maxWorkers=1`, files ordered by
> `test/setup/prioritySequencer.ts`), seen red, fixed, then seen green.
> Branch `tests/warm-polluters`.
>
> | Leak | Polluter | Victims | Fix |
> | --- | --- | --- | --- |
> | Rate limiter per-IP windows | any file writing as `x-forwarded-for: 10.1.0.1` | adr0924-p2c-verified-links | `warmReset.ts` calls `_resetRateLimitState()` |
> | SPA shell cache (`host/siteShell.ts`) | adr0391-blog-crawler-door | adr0384-prerender-routes | `warmReset.ts` calls `__resetShellCacheForTests()` |
> | Managed-provider decrypt cache, keyed by ref, not by store | mmxc1-managed-cache-scope | readiness | `warmReset.ts` calls `_clearManagedCacheForTests()` |
> | BYOK secret resolver plaintext caches, keyed by ref, not by store | adr0875-commerce-trust-live | commerce-route, commerce-ucp-route | `warmReset.ts` calls `clearCache()` |
> | Exporter registry emptied | adr1170-exporters-batch13a | adr1170-exporters-batch8, -batch11, cat11-subject-erasure, adr1169-cat9-cat10-erasure | polluter routed cold |
> | Index-adoption registry emptied | hostext-tenant-index-adoption | kanban-card-index-adoption | polluter routed cold |
> | Grant-audience registry emptied | adr1099-p2-audience | adr1099-p1-project-grant | polluter routed cold |
> | Registries an earlier boot fills | any `createApp` | core-shrink-s1-exchange-observers, adr0915-feature-public-paths | each resets in `beforeEach`, not only `afterEach` |
> | `host.mcp` advertised by an earlier boot | tool-catalog-sorted, steward/agrade-wire-blocked-residue | workflow-author-service | the file states `host.mcp` unsupported and restores it |
> | Closed-run fast path outlived its store (`executor/eventLog.ts`) | dispatch-outbox (its run `dup`) | dispatch-outbox-observability | **product:** `setEventLogBackend` clears the cache when the store changes. New case in `rfc0194-run-log-closed`, red with the fix reverted |
>
> Still cold, with the reason in `cold-files.txt`: adr1227-business-export-coverage.
> 13 test files declare collections owned by `test`, the catalog cannot forget a
> declaration, and filtering `test` out would loosen a ratchet over every owner.
> The two caches keyed by ref and not by store (managed keys, BYOK secrets) are the
> same shape as the event-log one. In production each store is installed once, at
> boot, so only tests can see them.

## Phases

| Phase | What | Exit | Status |
| --- | --- | --- | --- |
| E1 | Replay the start-up split over the Tracegate ledger (last 50 main commits) | median must-run < 5% | in progress |
| E2 | Warm-image spike (snapshot or warm worker) | < 100 ms per file start | done (see E2 results) |
| E3 | Manifest + 3 kit checks with sabotage witnesses | same verdicts on 20 commits | done (see E3 results) |
| P1 | Recorder split in tracegate-ci | E1's number live, miss ≤ 0.5% | — |
| P2 | Warm-image vitest pool | backend lane ≥ 5x faster | Level 1 leak sweep done 2026-12-19 (2.9x measured); gate backend lanes warm from #7110 (user decision); see the note above this table |
| P3 | Shared proof store | adopter train inherits ≥ 90% | — |
| P3b | Per-package proof key in place of the lockfile hash (content rule) | an adopter lockfile that differs only in unreachable packages reuses; every reach the static scan cannot bound is keyless | in review (#6709, see P3b) |
| P4 | Speculative prover | p50 train gate < 2 min | — |
| P5 | Kit in every adopter repo | adopter train < 5 min | — |

## P3b — a per-package proof key (2026-12-10, #6709)

**Decision.** Under the content rule, a footprint is judged by the locked packages
it can reach, not by the hash of the whole lockfile. Each adopter's lockfile differs
from upstream's, but all 721 packages they share resolve identically (measured
2026-12-08), so the lockfile hash meant no upstream proof was ever reusable in an
adopter repo.

**This changes a P3 rule.** P3 said a foreign repo whose lockfile differs never
reuses a proof. Under P3b, a keyed footprint is reused there when the packages it
can reach are identical. A **keyless** footprint keeps the P3 rule unchanged.

**The key** (`scripts/lib/tracegate-pkgkey.mjs`) may only be wider than the truth.
Its roots are:
- the bare specifiers of every loaded file;
- the lane's vitest config, its globalSetup files and their relative imports (these
  run in vitest's main process, which the recorder does not see);
- the recorder's executed `packages`;
- the recorder's new `pkgReads`: package directories the file read under
  node_modules, or ran code from.

The key closes over the lockfile npm's way. It uses every lockfile in the tree, so
a frontend test that loads backend sources resolves through the backend lockfile.
A workspace link is followed to its target. `global2` is the global digest with
lockfiles left out and each `package.json` projected by a **denylist** (metadata,
scripts and the dependency maps are dropped; every other field counts).

**Keyless classes** keep the whole-lockfile rule. A footprint is keyless when any
of these holds:
- a loaded or main-process file contains `require.resolve(`, `createRequire(`,
  `import.meta.resolve(`, `vi.importActual(`, `vi.importMock(`, or an `import(…)` /
  `require(…)` whose argument is not a string literal;
- a loaded file is unreadable;
- a node_modules read names no package, or lies outside every lockfile directory;
- the raw file has no `pkgReads` (an older recorder);
- globalSetup is not a list of string literals;
- the closure meets a workspace link whose target is outside its lockfile directory.

**Commit lookup.** A footprint whose commit is definitely absent goes to the content
rule first. A git error is not "absent": it takes the diff rule, which checks the
whole lockfile first.

**Review (#6709).** The first draft read packages only from import specifiers and
executed code. A package read as data was invisible to it, for example
`conformance-quarantine.test.ts` reading `node_modules/@openwop/openwop-conformance`
with fs. In this repo's own gate, a bump of that package left the key equal.
`scripts/test-tracegate.mjs` now has a RUN row for each class above. Sabotage
witnesses: dropping the `pkgReads` union reds the fs-read row; dropping the keyless
rule reds the resolve and dynamic-import rows.

**Open.** The diff rule for the frontend lane does not look at the backend lockfile.
That predates P3b and is not changed here. The keyless rate on a real recording is
not yet measured.

> **CORRECTED 2026-12-10 (P3b narrowing, the follow-up to #6709):** the first
> fallback was too broad to save anything. MEASURED on the Air ledger at #6709's
> head: 3,742 backend footprints, **all keyless**. Every one loads the recorder's
> own setup file, `test/setup/tracegateRecorder.ts`, which calls
> `createRequire(import.meta.url)('vitest/package.json')`. Most also load
> `byok/kmsBackends.ts`, `byok/kmsEncryption.ts`,
> `host/analytics/analyticsEngine.ts`, `host/isolation/workerEntry.ts`,
> `host/isolationAdapter.ts` and `packs/tarballLoader.ts`, each of which has a
> non-literal `import(…)`. Two more were prose in strings ("files import (nothing
> is fetched)"), which the text scan read as calls.
>
> The keyless rule now reads the file **parsed with TypeScript**, not as text. A
> load is bounded when its argument is a literal, or an identifier whose every
> lexically-resolved binding is a `const` initialised, through further such consts,
> to literals. That is the `const pkg = '@aws-sdk/client-kms'; import(pkg)` shape.
> The literal becomes a root, so an absent optional package stays an unresolved
> root, and its appearing still changes the key. `createRequire(import.meta.url)`
> bound to a const and called with a literal is bounded the same way.
>
> These stay keyless:
> - `.resolve(` on require, a createRequire result, or import.meta;
> - `.importActual` and `.importMock`;
> - a require or createRequire result used as a value;
> - `eval` and `Function`;
> - a file that does not parse cleanly;
> - any other computed load, unless its exact site is in `REVIEWED_SITES`.
>
> A site in `REVIEWED_SITES` is pinned by a hash of its call text plus the
> declarations behind its argument. Three files are listed today:
> - `tarballLoader` and `isolationAdapter` load pack modules by file URL. A repo
>   module they run is in `loaded`, and a package module is in the recorder's
>   packages and pkgReads.
> - `workerEntry` has two sites: a scripts/ module by file URL, and esbuild,
>   computed to hide it from the bundler, so `esbuild` is a root.
>
> **Not adopted:** "a dynamic import the recorder saw execute needs no key." The
> recorder cannot see a package that FAILED to load (absent), nor one served from
> the worker's module cache with no function called in this file's window. A
> computed specifier would then miss an absent-to-present change, which is exactly
> the optional-dependency case (the Azure KMS prune in CLAUDE.md).
>
> Also in this change:
> - A lockfile that is present but unparseable, or has no `packages` map, makes
>   the key uncomputable. It no longer reads as "the same nothing on both sides".
> - The recorder records `cp` and `copyFile` sources, and `glob` base directories.
>   A glob that can descend into node_modules is unmapped, so the footprint is
>   keyless.
>
> `scripts/proofline/p3b-pkgkey-measure.mjs` now reads files at each footprint's own
> commit and skips footprints whose commit this repository lacks. Measured
> statically on the same ledger, with pkgReads taken as empty (an upper bound;
> a real recording can only add unmapped-read causes):
> - **backend: 3,594 of 3,737 own footprints keyed (96.2%)**. Five foreign
>   footprints were skipped.
> - **frontend: 1,446 of 1,472 keyed (98.2%)**.
>
> The keyless rest is mostly the corpus schema's `require.resolve` (correctly
> keyless), `vi.importActual`, and unreviewed computed loads in individual tests.
>
> > **CORRECTED 2026-12-10 (review of 62c519c09f): the 96.2% was wrong.** It
> > counted two production files as keyed that must not be.
> > `host/contractProvenance.ts` and `host/workflowChainPackLoader.ts` import
> > `createRequire as nodeCreateRequire` and `.resolve` the conformance package.
> > The parse matched only the literal name `createRequire`, so neither rule fired.
> > A conformance version bump left the key equal.
> >
> > node:module is now tracked however it is bound: renamed, destructured,
> > namespace, default import, `await import`, `require('module')` and
> > `getBuiltinModule('module')`. The module object may only be read as
> > `.createRequire` or a safe export; anything else is keyless.
> >
> > Also keyless now:
> > - indirect eval and Function: `globalThis.eval`, `(0, eval)`,
> >   `new window.Function`, an alias, or `.eval` / `.Function` called or passed;
> > - computed members of a module object, a require, or `module`, and called
> >   computed members of a free global;
> > - `vi.mock(<computed>)`;
> > - `with`;
> > - a const that is assigned anywhere.
> >
> > node:vm calls and `new Worker` are CODE sites, keyless unless reviewed. Two
> > files are reviewed: `host/sandbox.ts` (a fresh context with no
> > importModuleDynamically) and `host/wasiSandbox.ts` (a worker source that
> > requires node: builtins only). The recorder's own file is exempt from the scan,
> > since it is a global input that wraps vm.
> >
> > Re-measured statically:
> > - **backend: 772 of 3,737 keyed (20.7%)**. 2,925 footprints load
> >   `workflowChainPackLoader.ts`, whose `.resolve` of the conformance package is
> >   keyless by design.
> > - **frontend: 1,445 of 1,472 keyed (98.2%)**.
> >
> > **Literal resolves are roots (coordinator decision, same day).** What
> > `.resolve('<literal>')` depends on is in that package's lockfile entry
> > (version, integrity, resolved): whether the package exists, where it is, and
> > its exports map. A file read after the resolve is a pkgRead. So a literal or
> > const-chained specifier on a require whose base is THIS file (the free
> > `require`, `createRequire(import.meta.url | import.meta.filename | __filename)`,
> > `import.meta.resolve`) makes the package it names a root (`'pkg/package.json'`
> > gives `pkg`).
> >
> > These stay keyless:
> > - a computed specifier;
> > - any second argument (`{ paths }`, a parent URL);
> > - another base;
> > - an absolute specifier;
> > - a relative specifier that leaves the repo or lands in node_modules.
> >
> > A require CALL whose base is not this file is now keyless too, for the same
> > reason. Both conformance shapes are keyed with `@openwop/openwop-conformance`
> > as a root, and a version bump, an integrity change or the package appearing
> > each changes the key.
> >
> > Re-measured statically:
> > - **backend: 3,585 of 3,737 keyed (95.9%)**;
> > - **frontend: 1,445 of 1,472 keyed (98.2%)**.

> **CORRECTED 2026-12-19 (Proofline exit check, release manager session 76): live
> footprints were far below the static number, and two recorder-side causes explain
> most of the gap.** Of the footprints recorded since 12-16, **backend 1,926 of
> 21,120 (9.1%)** and **frontend 0 of 8,040** were keyed. Two causes:
> - **15,301 backend footprints.** better-sqlite3/lib requires 'bindings', so Node
>   probes `…/better-sqlite3/lib/node_modules`, and `packageDirOf` mapped that probe
>   to no package. A trailing `node_modules` inside a package's subdirectory now maps
>   to that package. Whether that directory exists is decided by the package's
>   installed files, which its lockfile entry covers. The package's own
>   `<pkg>/node_modules` and `node_modules` itself stay unmapped (keyless).
> - **3,229 backend and 7,887 frontend footprints.** The recorder imported
>   `tracegate-pkgkey.mjs` into every worker, and that file's
>   `createRequire(<backend package.json>)` is a require whose base is not the file.
>   `packageDirOf` now lives in the recorder, which is a global input; pkgkey
>   re-exports it. The recorder now imports no repo module.
>
> Measured after the fix:
> - **Re-judged on the same ledger** (files at each footprint's commit; untracked
>   generated modules from the working tree):
>   - backend **24.4% exact**, up to **47.9%** as an upper bound (only the first
>     unmapped read is recorded);
>   - frontend **98.1%**.
> - **Real recordings of the same 30 + 30 sampled files**, old code then new:
>   - backend **3/30 → 16/30**;
>   - frontend **0/30 → 30/30**.
>
> The next backend cause is `features/filmSceneRegistry.ts`, an unreviewed computed
> load (10,203 ledger footprints and 12 of the 30 sampled). It is a REVIEWED_SITES
> decision, left to its own review. Test: `scripts/test-tracegate.mjs` (P3b
> packageDirOf, recorder probe, recorder import closure).

## E1 results (2026-12-08)

Script: `scripts/proofline/e1-replay.mjs` (read-only on the Tracegate ledger). Window: the
last 50 first-parent commits on `origin/main` touching `backend/typescript/` (`6250e152e` …
`85adbdf78`). Each of the 3,765 backend test files is scored from its newest v4 footprint;
suite time is the sum of their `durationMs` (905 s). Changed function keys come from
`tracegate.mjs`'s own `model()` on both sides of each diff, so "changed" means what the
gate means.

**The start-up set S** was measured, not inferred: one probe file that only calls
`createApp`, run once under the recorder's ADR 0968 boot-split mode
(`OPENWOP_TRACEGATE_BOOT=1`). Start-up = the import window (app source evaluated on import)
plus the `createApp` window: 2,337 app modules evaluated, 1,934 function keys, 1,292 reads.
47 files still ran after `createApp` returned (backfills, seeders, sweeps that boot starts
and does not await). Those are NOT in S.

### How wrong is "executed minus S" as a test's post-start-up set?

Gate footprints use binary coverage, so they cannot say whether a start-up function ALSO
ran after start-up. To measure that, 40 random booting test files were re-run in the
boot-split mode (`validate`), which records each phase separately:

- 10.4% of the keys a test really ran after start-up (3,722 of 35,719) had also run in
  start-up. Examples: `logger.emit`, `sanitizeFreeText`, the sqlite migration helpers in
  `storage/sqlite/schema.ts` (tests that open a fresh store).
- 5.0% (1,792) were invisible to the replay's proxy even with the same-file arm: every one
  of the 40 tests had some (25–132, median 37). Under that proxy, an edit to one of those
  functions would have been skipped for a test that ran it.
- The union of such dual-use keys saturates: 380 keys after 40 tests, and the last 20 tests
  added 11. The replay removes them from S (`--dual`). The tail it has not seen is the
  remaining risk of every number below.

### Must-run per commit (50 commits; 1 is a lockfile change that runs everything)

| Rule | Files median | Files p90 | Time median | Time p90 | Time mean |
| --- | ---: | ---: | ---: | ---: | ---: |
| current (today's `invalidates()`) | 1,884 (50.0%) | 3,169 (84.2%) | 646 s (71.4%) | 800 s (88.5%) | 57.5% |
| proxy: arm (a) only | 270 (7.2%) | 2,199 (58.4%) | 137 s (15.1%) | 688 s (76.1%) | 35.7% |
| proxyKit: arm (a); whole-app tests keep current rule | 736 (19.5%) | 2,326 (61.8%) | 282 s (31.2%) | 697 s (77.0%) | 41.6% |
| proxyKitImp: proxyKit; import edits judged by binding | 690 (18.3%) | 2,246 (59.7%) | 277 s (30.6%) | 689 s (76.1%) | 39.8% |
| split: arm (a) + module-level registry arm (b) | 1,805 (47.9%) | 2,709 (72.0%) | 631 s (69.8%) | 761 s (84.1%) | 52.1% |

Arm (a): a start-up function's edit counts for a test only if the test ran a non-start-up
function in the same file, or a test file imports that file. Top-level, constant and import
edits in a start-up module are absorbed on the same condition. Start-up READS (pack
manifests, `packs/.steward-manifest.json`) stay dependences in every row; absorbing them too
would move proxy's median to 206 files (13.1% of time). "Whole-app tests" = 796 files
(28.7% of suite time) whose source enumerates a registry (route table, `registered*()`,
catalogs, ratchets), matched by a regex in the script.

**Exit criterion (median must-run < 5%): NOT met by any safe rule.** The unsafe proxy gets
to 7.2% of files and 15.1% of time. With whole-app tests kept on today's rule, it reaches
19.5% of files and 31.2% of time. The p90 barely moves under any rule (58–62% of files),
for reasons a start-up split does not touch:

- Real post-start-up hubs: `openSqliteStorage`, `storeMediaAsset`, `routes/runs.ts`
  middleware, the body-parser and publishing middleware every HTTP request passes through.
- Modules outside `backend/typescript/src` (`contracts/*.ts`, `packs/*/index.mjs`). The
  recorder does not key them, so any edit to one runs every test that loaded it.
- Start-up reads of `packs/.steward-manifest.json`, which 5 of the 50 commits changed. Each
  ran about 1,720 files.

### Misses: would the split have selected every real red?

The input is 197 red packets. 73 backend file-packets failed alone at the same tree. Each
was judged against what its tree adds to `main` (the merge base): a packet's own
`base = head^` is only the last car of a train, and the first pass used it and blamed the
wrong diff.

| Verdict | Count |
| --- | ---: |
| Current rule did not select either (date, docs or env reds; not a split question) | 8 |
| No footprint (both run it) | 2 |
| Proxy and current both select | 53 |
| **Proxy skips, current selects** | **10** |

The 10 are:

- **7 are real proxy misses, all one test: `adr1169-data-catalog.test.ts`.** It enumerates
  every store the booted app registers, and failed when a feature added a store at module
  top level (`kb`, `collab:attach:*`). Those are start-up-only edits in modules whose
  functions the test never calls, so arm (a) absorbs them.
- 2 are `ads-api-version-tripwire` (a date bomb: "within 60 days of sunset"). Current
  selected it only because of an unrelated edit in the same tree.
- 1 is `collab-derive` inside a 25-file timeout storm; it is load, not a regression.

A module-level registry arm (b) catches all 10, but it gives back almost all the saving
(the split row). The reader side of the store registry is `hostExtPersistence.ts`, and
nearly every test reads its own rows through that same module. Keeping whole-app tests on
the current rule (proxyKit) also catches all 9 that are not load.

### What E1 says for the design

1. Arm (a) is worth a 7x cut at the median (50% → 7% of files) and is sound for ordinary
   tests, **provided the recorder splits phases itself.** A binary-coverage approximation
   is unsound: 5% of post-start-up keys were hidden in every sampled test. P1 must record
   phases with count-mode coverage at an end-of-start-up mark (ADR 0968's machinery, which
   cost +12.5% when measured). It must not subtract a start-up set.
2. Arm (b) cannot be module-level. In this codebase the registry and the data path are the
   same module. It has to be entry-level: the manifest records which entries a test READ,
   and a whole-app test reads all of them. That is E3's job. Until E3, the whole-app tests
   keep today's rule, and the honest number is proxyKit: **median 19.5% of files, 31% of
   time.**
3. The tail is mostly not start-up. Proofline needs more than the split to move p90:
   - keys for modules outside the lane's `src/`;
   - per-entry dependence on start-up reads (the steward manifest, pack manifests);
   - a proof of "behaviour unchanged" for hub functions, which no footprint rule gives.

**Weakest assumption.** The start-up set comes from ONE boot configuration (memory storage,
default env), and the dual-use correction comes from 40 sampled tests, not all 3,765.
Tests that boot differently (sqlite, feature toggles, adopter features) run start-up work
the probe never saw. A real post-start-up use outside the sampled 40 is invisible to the
replay. Both make the proxy rows optimistic. The miss check covers only the reds that were
recorded, and 7 of its 10 interesting rows are one test file.

## E2 results (2026-12-08)

Spike code: `backend/typescript/test/proofline/` (harness, not part of the suite:
no file there matches `*.test.ts`). Reproduce with
`bash test/proofline/e2-measure.sh <cold|warm> <sample> <out> <workers>` and
`node test/proofline/e2-summarize.mjs <out> [<cold-out>]` from `backend/typescript`.

> **Note (2026-12-11, #6765 review):** `e2-measure.sh`, `e2-summarize.mjs` and
> `createAppCost.mts` are not in this PR. They land with #6690 (the P2 warm pool, the
> code path for this harness), so the commands here and in "What a booted app costs"
> below work only once #6690 has merged. **#6765 merges AFTER #6690.**
Samples: `sample.txt` (41 files: every 85th test file plus the four whole-app
invariant tests named in the brief; 24 boot `createApp`) and `sample200.txt`
(200 files: every 17th plus the 41). Machine: MacBook-Pro-48, node 22.13.1,
vitest 4.1.12, load 10–31 on 10 cores during the runs, so absolute numbers are
one contended machine's; the ratios between back-to-back runs are the result.

> **Note (2026-12-11, on merging into main):** "no file there matches `*.test.ts`"
> was true of the spike branch. On main the directory also holds the E3/P5 kit
> tests (`kit.test.ts`, `probes.test.ts`, `probe-accessor-ratchet.test.ts`), which
> are part of the suite. The E2 harness files themselves still are not.

### Verdict

**Candidate A (V8 start-up snapshot) is rejected. Candidate B (warm worker) works,
and meets the < 100 ms per-file start for files after a worker's first.** B alone
is about 2.3–3x on the backend lane. P2's ≥ 5x needs a second level, "boot-warm",
that B's measurements size but the spike did not build: see "Path to P2".

### Candidate A: why it was dropped

`test/proofline/snapshotAttempt.sh` bundles the backend and its npm dependencies
into one CommonJS file (4,102 inputs, 40 MB) and runs `node --build-snapshot` on it.
It fails at module scope, before `createApp` is reached:

1. `ReferenceError: WebAssembly is not defined`. The npm `undici` package
   instantiates llhttp WASM when it is imported, and WebAssembly is unavailable
   while a snapshot is being built. The import chain is
   `src/notifications/emitter.ts → webPush.ts → pushEndpointPolicy.ts →
   host/webhookEgressGuard.ts → undici`.
2. Native addons (`better-sqlite3`, `@resvg/resvg-js`) cannot live in a snapshot,
   and `require` during a snapshot build loads only built-ins. They would have to
   be lazy everywhere they are imported.
3. **The blocker that decides it:** even a built snapshot would not reach
   vitest. Test files import about 1,300 internal paths
   (`../src/host/typedTables.js`, …), and vitest's module runner transforms and
   evaluates those itself. A snapshot holds the bundle's scope-hoisted copies, which
   have no per-module identity that a test import could resolve to. Using it would
   mean a custom pool whose workers boot from the blob, plus a resolver mapping every
   `src/` path into the bundle. That is more work than B, and it buys only the
   import step, which B already removes.

### Candidate B: what was built

`test/proofline/vitest.proofline.config.ts` runs the ordinary backend config with:

- **project `warm`**: `pool: 'forks'`, `isolate: false`. A worker keeps its module
  graph across files. `warmReset.ts` runs before every file. It restores
  `process.env` to the worker's baseline (except the runner's own `VITEST_*`) and
  `cwd`, and after each file it runs `unstubAllEnvs`, `unstubAllGlobals`,
  `restoreAllMocks` and `useRealTimers`.
- **project `cold`**: `isolate: true`, for files that swap modules (`vi.mock`,
  `vi.doMock`, `vi.unmock`, `vi.resetModules`, `vi.importActual`,
  `vi.importMock`), routed by a static scan of each file's text. A mocked module
  cannot take effect in a graph where its importers are already evaluated. 274 of
  3,381 backend test files (8%) are in this class; 13 of the 200-file sample were.

### Numbers

Per-file **start** = vitest's prepare + collect (import) + setup, i.e. everything
before the file's own hooks. **Test** = hooks + tests, which includes a file's own
`createApp` in `beforeAll`.

| Run (same files, back to back) | Wall | Start, per file | Test, per file | Peak RSS per worker |
| --- | --- | --- | --- | --- |
| 41 files, 4 workers, cold | 32 s | p50 2,068 ms | 0.68 s mean | 689 MB p50 (one process per file) |
| 41 files, 4 workers, warm | 17 s | after the first: p50 15 ms, p90 73 ms; 32 of 35 under 100 ms | 0.61 s mean | 761 MB p50, 890 MB max |
| 200 files, 6 workers, cold | 94 s | p50 1,899 ms, mean 1,849 ms | 0.76 s mean | 647 MB p50, 754 MB max |
| 200 files, 6 workers, warm | 40 s | after the first: p50 14 ms, p90 34 ms; 172 of 181 under 100 ms | 0.44 s mean (steady state) | 1,035 MB max |
| 200 files, warm, shuffled (seed 1237) | 41 s | after the first: p50 17 ms, p90 72 ms; 157 of 172 under 100 ms | 0.57 s mean | 775 MB max |

> **Note (2026-12-11, #6765 review): the denominators.** "After the first" counts every
> file that was NOT the first file of its process (`e2-summarize.mjs`: a file is "first"
> when it is the first RSS line of its pid). A cold-project file runs in its own process,
> so it always counts as a first file. In the unshuffled 200-file run, 19 files were first
> in their process (13 cold plus 6 warm workers), leaving 181. The shuffled run started 28
> processes, leaving 172. The spike did not record why it started 9 more, so read 172 and
> 181 as two different samples, not as one sample minus 9 failures. The 41-file run's 35
> counts the same way (41 minus 6 first-in-process files).

Worker-time on the 200 files: cold 370 s start + 151 s test; warm 109 s + 102 s.
The warm start total is dominated by each worker's FIRST file (which imports the
graph, as cold does) and by the cold project. The mean start of later files is
200–270 ms: the p50 is 14 ms, but a file that pulls in modules no earlier file
loaded pays for those.

**What a booted app costs once modules are warm** (`createAppCost.mts`, which lands with #6690): the first
`createApp` takes 0.5–1.5 s and later ones 180–230 ms on a quiet machine (650 ms
under load 17). A CPU profile of five warm boots: about 157 ms per boot re-reads and
re-validates the agent packs from disk (`loadAllLocalAgents → loadAgentsFromManifest`,
61 ms of that in `compileValidator`). Then come `registerAllRoutes` (50 ms),
`registerBackendFeatures` (43), chain packs (35) and revision recording (35).
Storage migrations take about 20 ms. **Each warm file that boots therefore still
pays about 0.2–0.65 s in `createApp`, so these files miss < 100 ms to their first
test.** This is what boot-warm removes.

**Restoring storage is cheap** (`bootDbSize.mts`): after a boot, the memory://
storage holds 43 tables, 494 rows and 1.7 MB. Refilling a live connection from
that image with `ATTACH` plus `DELETE` / `INSERT … SELECT` per table takes
0.7–1.1 ms. `better-sqlite3` deserialize takes 0.1 ms.

### Leak list (passes cold, fails warm)

Each of these is reproducible. **None failed cold, and no file passed warm but
failed cold.**

| Files | Class | Cause | Fix |
| --- | --- | --- | --- |
| `adr0910-operator-sweep`, `adr1203-typed-table-parity` | module swap | `vi.mock('pg')` and similar have no effect once the importer is already evaluated | routed to the `cold` project: pass |
| `adr1016-model-router-routes`, `i18n-error-envelope` | env | earlier files leave `OPENWOP_TEST_AUTH_ENABLED`, `OPENWOP_STORAGE_DSN`, `OPENWOP_SESSION_SECRET`, `OPENWOP_AUTH_DISABLE_COOKIES` and others set | `warmReset.ts` env restore: pass |
| `cms-nodes`, `adr1049-site-nav`, `docs-backfill-route-system-site`, `system-site-operator-byline` | process-scoped once-guard | eight system-site seeders memoise `let ensuring: Promise \| null` once per PROCESS (`host/systemSite.ts:550`, `systemSiteDocs`, `systemSiteSeo`, `systemSiteBlog`, `marketingContentPages`, `comparisonPage`, `featuresPage`, `systemBrand`). The second `createApp` in a worker gets a fresh storage but no seed | **verified:** keying the memo on `__hostExtStorage()` made the 41 pass under two shuffle seeds (experiment, reverted) |
| `adr1186-analytics-event-outbox`, `career-apply-chain-gate`, `crm-node-through-surface` | registry left by an earlier boot | each expects the module defaults, but an earlier file's `createApp` or registrations (feature surfaces, node adapters, event hooks) are still installed. The outbox test finds 18 rows in a storage it just opened | needs a per-file registry reset or a boot epoch (P2) |
| `strategy-pii-and-archival` | import-set dependence | it asserts `title` is not PII. That holds only while the modules that declare `title` as PII are not loaded, and in a warm worker they are | the test pins a partial-graph fact: fix the test or scope the PII registry |
| `safe-mode-baseline-census` (tool census) | class 13: agent-tool registry, entries ADDED | `registerFeatureAgentTool` changes the registry for the process. The three `toc2cd11-*` files left their probes live | `warmRegistries.ts` restores the worker-start registry (`__snapshotAgentTools`) |
| `safe-mode-baseline-census` (`contentOrigin`) | class 13: agent-tool registry, an entry REPLACED | `adr0893-voice-session-authority` registers a recorder under `openwop:feature.code-exec.nodes.run`, declared `workspace`; the real tool is `outside`. The id stayed live, so only the `outside` set lacked it | the same restore puts the real tool back |
| `core-shrink-s6-well-known-snapshot` | class 14: once-per-process init | `initInMemorySurfaces` keeps the FIRST caller's data dir, and the host-surface registry advertises it in the `host.fs` note. In the 2026-12-23 train that note was the only field that differed, and it named an `openwop-gp-` dir, `campaign-grounding-policy`'s. It leaks only when that file runs before any app boot in the worker | `__resetInMemorySurfacesInit` and `__resetHostSurfaceRegistry`; the file's `cold-files.txt` line is removed |
| `workflow-budgets` (`stampRunCostOnTerminal`) | class 15: per-run cost rollups | `workflow-fleet-insights` books 0.5 + 99 USD on a run called `r1`; the rollups live for the process, so the later file's own `r1` was stamped 99.95 instead of 0.45 (2026-12-23 train) | `__resetCostRollupsForTests` |
| `builtinMcpServer` | class 16: connection-provider registry | `run-abort-signal` registers a loopback `http://` MCP peer and leaves it, as about ten files do; every built-in must be https (2026-12-23 train) | `warmRegistries.ts` restores the worker-start registry (`__snapshotProviders`) |

> **ADDED 2026-12-23: classes 13 and 14 (the three rows before the last; class 15 followed the same day).** They were found in a
> merge train, not in the 2026-12-08 spike. `test/setup/warmReset.ts` lists every class;
> 5 to 12 are described only there.
>
> - **Restoring the tool registry loses no feature tool.** Every feature tool is
>   registered by a boot (`registerRoutes` or `registerWorkflowRoutes`), with no
>   once-only latch, so the next file's `createApp` registers it again. The declared
>   compute projections are registered once, when the feature registry loads, which is
>   before the snapshot. A tool registered at import by a module loaded later would be
>   lost, so case 11 of `warm-pool-cold-routing.test.ts` fails on one.
> - **Not reset, and able to leak the same way** (`host/inMemorySurfaces.ts`): the
>   in-memory rows (`_kvState`, `_tableState`, `_cacheState`, `_blobState`, `_queueState`,
>   `_busState`, `_vectorState`, `_searchState`, `_nosqlState`, `_memoryState`), the
>   per-tenant SQLite pool (`_sqlPool`), `_tableSchemas`, `_blobPresignTokens`,
>   `_busInFlight`, `warnedMissingOwner` and `_lastMediaSweepMs`.

These leaks are **order-dependent**. The four system-site files passed in one
unshuffled 41-file run and failed in every shuffled one. A warm pool's verdicts
are only evidence once each class has a mechanical guard, not a passing run.

**A memory leak goes with the state leaks.** Every `createApp` stays reachable.
After 12 boots in one process the heap holds 25 `better-sqlite3` `Database`
objects and 51,528 Express router `Layer`s. The heap snapshot's retainer path is a
module-level append-only observer array (`const observers: Observer[] = []` with
`.push(fn)` in `humanChatMessageObservers`, `inboundMessageObservers`,
`interruptResolutionObservers`, `exchange/settledObservers`,
`handoff/handoffObservers`). Each boot adds a closure over its own storage. That
costs about 5 MB of heap per boot (heap 248 → 403 MB over 30 boots, i.e. 155 MB / 30
≈ 5.2 MB). *(CORRECTED 2026-12-11, #6765 review: this read "about 8 MB", which its own
figures do not give. #6690's "about 8 MB → 4 MB per boot" comes from a separate
measurement that is not recorded here; cite #6690 for it, not this line.)* It is also a
correctness leak: an event in file N runs observers bound to the storages of files
1..N-1. Active handles stay at 2, so boots leave no timers or sockets behind.

### Path to P2 (warm-image vitest pool)

1. **Level 1 (this spike, ready to productionise).** Split the backend lane into
   a warm project (`isolate: false`) and a cold one for module swaps.
   - Make `warmReset.ts` a base setup file.
   - Add a ratchet that fails a new `vi.mock` file landing outside the cold list,
     or generate the list.
   - Fix the remaining leaks at the source. The leak table has five rows; the harness
     already handles the first two (module swap: the `cold` project; env:
     `warmReset.ts`). That leaves three rows, plus the observer leak described below the
     table *(CORRECTED 2026-12-11, #6765 review: this said "the four rows")*:
     - key every process-scoped once-guard on the storage instance;
     - make observer and hook registries keyed (or reset on boot), so a re-boot
       replaces instead of appending;
     - give registries a per-file reset hook (`__clear*` already exists for
       138 modules);
     - fix the partial-graph test.
   - Recycle a warm worker after N files or M MB until the retainers are gone. The
     200-file runs reached 1.0 GB at 28 files per worker.
   - Expected: about 2.5–3x on the backend lane.
2. **Level 2, boot-warm (needed for ≥ 5x).** Boot once per worker, then make each
   file's `createApp` with the standard test config a reset rather than a boot:
   - restore storage from the post-boot image (about 1 ms, measured);
   - fire a "boot epoch" signal that every storage-bound module cache and once-guard
     subscribes to;
   - skip re-registration, because registries are already populated and keyed.
   This takes the remaining 0.2–0.65 s `createApp` cost out of about 1,550 app-booting
   files. Memoising the agent-pack read and validate step by file hash (about
   157 ms per boot, pure) is a production win on its own and a safe first step.
3. **Safety, from the ADR's rules.** A warm pool never decides a merge alone until
   each leak class has a guard that a sabotage witness has proved. The daily full
   uncached run stays cold (`isolate: true`). That gives a standing A/B, and any file
   whose verdict differs between the two runs is a P0, like a Tracegate MISS.

> **CORRECTED 2026-12-19 (Proofline exit check, release manager session 76): in
> report mode the A/B runs off the gate.** Since 2026-12-09 the A/B has been in report
> mode: `ci.sh` forces its exit to 0, so it decides nothing. It still ran a second
> full backend suite inside every FULL gate, up to 3,039 s (50.7 min) on 12-19 00:44Z
> (`stage-times-…:226`). In report mode (`OPENWOP_PROOFLINE_AB` unset or `report`),
> the gate now records no cold verdicts and runs no warm pass. The Tracegate daemon's
> nightly runs both at origin/main: its backend lane records cold verdicts, then
> `proofline_ab_nightly` runs the lane warm and logs P0s to the same
> `<git-common-dir>/proofline/ab-diffs.tsv`. The gate's verdict is unchanged: `on`
> and any unknown value still run and enforce the pass in the gate, and `off` still
> skips it. The A/B's evidence now depends on an installed daemon, and none is
> installed on the Air (`launchctl list`, 2026-12-19); `scripts/tracegate-daemon.sh
> nightly` runs it by hand. Also fixed here: `proofline-ab.mjs` had a hand-rolled entry
> guard, so run through a symlinked path it compared nothing and exited 0. Under
> `on` that reads a P0 as green. `scripts/check-entry-guard.mjs` did not see that form
> of the guard. Witness: `scripts/test-proofline-ab-offgate.sh`.

## E3 results (2026-12-08, branch `feat/proofline-e3`)

**What was built.**
- **Emitter:** `backend/typescript/src/proofline/emit.ts` boots `createApp` once, the way the whole-app tests do: `memory://` storage and a private empty pack dir. It then writes a canonical host manifest. Collection is in `src/proofline/collect.ts`.
- **Shape check:** the manifest declares its own `sections`. `assertManifestShape` (`src/proofline/manifest.ts`) refuses a manifest whose section list drifts, or in which any section is missing or empty. The emitter exits 1 on a refused manifest, and so does the kit.
- **Kit:** `src/proofline/kit/rules.ts` holds the rules as pure functions. Its CLI is `kit/cli.ts`, its wrapper is `test/proofline/kit.test.ts`, and nothing in the kit boots the app.
- **Determinism:** the manifest is byte-identical across repeated emits of one tree.

| Section | Source (the accessor today's tests read) | Entries at `85adbdf78f` |
| --- | --- | --- |
| stores | `buildDataCatalog`, `registeredHostExtNamespaces`, `registeredTenantPurgeHookIds`, plus per-store facts: value cap, cap-exempt, tenant-scoped, org-keyed | 614 |
| routes | the Express `_router` walk from adr1185-iso10, widened to every route | 2,123 |
| dsar | `registeredSubjectEraserIds`, plus the new read-only `listSubjectExporters` (exporters, mirrors, exemptions) | 163 erasers, 158 exporters, 4 exemptions |
| orgDelete | `ORG_DELETE_OWN_CASCADE` + `listOrgDeletedHooks` | 4 own-cascade, 3 hooks |
| features | `BACKEND_FEATURES` + the toggle and dependency registries | 132 |
| packPins | `getFeaturePacks` per feature | 124 |
| settings | OPENWOP_* names read during start-up, observed through a `process.env` proxy installed before the app's modules load; names only | 186 |
| hostSlots | `createHostAdapterSuite` keys | 14 |

**The three rules.** Each has sabotage witnesses in `test/proofline/kit.test.ts`:
1. **`stores-declared`.** Every registered store has a declaration, and every declaration names a registered store. Against `docs/data-catalog.json`, the store set, every entry, the summary and the purge-hook declarations must all be equal. Adopter mode follows ADR 1217 D4: an operator's own store may be absent or undeclared. This replaces steward adr1182 cases 1–2 and adr1169 case 1b. Witnesses: an undeclared store, a declaration with no store, an upstream entry drifting, and adopter mode passing.
2. **`erasers-have-exporters`.** Every eraser is either mirrored by an exporter or exempt with a reason. Every exemption and every mirror must name a registered eraser. This replaces adr1170 case 7. Witnesses: an exporter that stops mirroring, a ghost exemption, and a ghost mirror.
3. **`org-delete-covers-org-keyed`.** `compareOrgDeletedSubscribers` over the manifest finds no missing, unmapped or undeclared subscriber. This replaces adr1191-teardown-catalog-walk M5. Witnesses: dropping `access-teams` from the own cascade, a new org-cascading store, a hook that names no collection, and a hook that deletes an undeclared org link.

**Verdict agreement.**
- **History:** the last 20 first-parent `origin/main` commits, `f4627317b0` … `85adbdf78f`, were replayed with `scripts/proofline-e3-validate.mjs` in a scratch worktree. At each commit it emitted the manifest, ran the kit, and ran the original files with the JSON reporter, reading the exact cases each rule replaces. **20/20 agree on all three rules.**
- **Weak evidence alone:** all 20 commits were green, and the manifest changed only once in 19 transitions (`8f3b0ccf12` → `ee08db9e53`).
- **Red side:** three real source sabotages were applied at `85adbdf78f`:
  - an undeclared `DurableCollection` added at boot;
  - `exportSubjectFeedback` registered with `mirrors: []`;
  - `access-teams` dropped from `ORG_DELETE_OWN_CASCADE`.
  
  **3/3 agree.** Each turns exactly its own rule red, on both sides, and the other two stay green on both sides.
- **Harness bug:** the first replay disagreed on six commits. Before #6655, the catalog ratchet cases lived in `adr1169-data-catalog`, not `test/steward/adr1182`. The harness now matches cases by title across files, and the kit was not changed.

**Time** (20 commits, Pro-48, with a peer's merge train running the whole time):

| Step | Median | p90 |
| --- | --- | --- |
| Emit (one boot, for the whole manifest) | 3.2 s (boot 2.8 s, collect 0.12 s) | 5.3 s |
| Kit, checks only | 11.5 ms | 15.6 ms |
| Kit CLI, wall incl. tsx start | 0.32 s | 0.42 s |
| Kit vitest wrapper over an emitted manifest (11 tests) | 0.33 s | — |
| Original files, one vitest run (3–4 files, each boots the app) | 11.4 s | 17.0 s |

So once a tree's manifest exists, the three rules cost about 12 ms instead of about 11 s, and every further kit rule adds milliseconds, not another boot. Emit is paid once per tree, and with `diffManifests` it can be skipped when no start-up input changed. A warm image (E2/P2) would also cut the remaining boot cost.

**What could not be expressed as a manifest check:**
- **Source and behaviour halves of the org-delete test.** The ratchet that `ORG_DELETE_OWN_CASCADE` equals the `.delete(` calls in `deleteOrg`'s body is a fact about source text, not a registry. Its behaviour half (seed rows, delete the org, nothing left) needs the app. Both stay as tests, or become generated probes (decision item 4).
- **Pinned inventories and behaviour in adr1170.** Case 7's pinned exporter-id list and exemption list are upstream inventories, not rules; they could be fed in as config. Cases 8–12 are HTTP behaviour.
- **Route access ceilings.** The manifest has every route, but only 23 of 2,123 carry named route-local guards (15 of them anonymous). Access is decided in router-level middleware or inside handlers, so "the access predicate of route X" is not a registry fact today. An iso10-style rule needs a route-declaration registry first.
- **Per-store row caps.** No such registry exists. The manifest records the ADR 1180 per-value cap and its exemption only.
- **Expressible but not done:** the adr1182 2b schemaless ceiling and the adr1169 2c purge-hook covers.

**Shared with P1** (agreed with E1):
- `src/host/tracegateEntry.ts` `recordEntry(source, key)` calls `globalThis.__tracegateEntry` only when the recorder installs it. The registry accessors behind stores, dsar, orgDelete, features and packPins report `'*'` for an enumeration or the entry key (`namespace`, eraser/exporter id, hook id, feature id, `feature/*` for pack pins).
- `diffManifests(a, b)` returns per-section added/removed/changed keys in the same spellings.
- **Still open in P1:** constant reads (`ORG_DELETE_OWN_CASCADE`, `BACKEND_FEATURES`), the `_router` walk, and test-phase env reads.

**Observed in passing.** `adr1170-subject-export` case 12 (self-export throttle) failed once, 200 vs 429, in a 16-file batch under load. It passed alone twice, and also passed on clean `main`. Nothing in E3 touches that path.

## P5 groundwork (2026-12-08, branch `feat/proofline-kit`)

**What shipped in this PR:**
- **The kit lane in the gate.** `scripts/ci.sh` runs `npm run proofline:kit` straight after the backend typecheck, before every vitest lane. It boots once, writes the manifest and checks five rules; a red stops the gate. Adopter trees (no `docs/steward/`) run it in ADR 1217 D4 adopter mode.
- **The original tests stay.** They keep running in vitest until the kit has agreed with them for two weeks of gates.
- **A ratchet on new registry tests.** `test/steward/proofline-whole-app-registry-ratchet.test.ts` refuses any new test that boots the app to read a registry, unless the test carries a `// proofline-kit: <reason>` note. The 28 existing tests are pinned and the list may only shrink.
- **Rule 4, `schemaless-ceiling`.** Replaces case 2b of the adr1182 steward ratchet, and is upstream only. Its ceiling lives in `backend/typescript/proofline-kit.json`, and `test/steward/proofline-kit-config-parity.test.ts` holds it equal to the steward constant.
- **Rule 5, `purge-hooks-declared`.** Replaces case 2c of `adr1169-data-catalog`. Both new rules have sabotage witnesses.
- **One entry point.** `src/proofline/kit/cli.ts` takes `--emit`, `--manifest`, `--catalog`, `--config`, `--adopter` and `--json`. It is documented in `docs/PROOFLINE-KIT.md` for adopters, with DeckTalk as the first consumer. Wiring adopters up is a later PR.
- **Generated probes.** `src/proofline/probes.ts` and `probe.ts` run against one booted app. The collection registry now exposes each collection's own `idOf`, `tenantOf`, validator and `put` to the probes (`hostExtCollectionProbe`). That lets a probe write a synthetic row exactly as the collection's writer would. A recording proxy finds the fields the collection's own functions read.

**Probe results** (one boot, `memory://`):

| Probe | Result | Time |
| --- | --- | --- |
| Org: seed one row per declared org `cascade`/`unlink` reference, `deleteOrg`, read back | **5/5 references removed**. Three keyed-by-org collections are skipped because their key shape is not declared. Witness: a store that declares a cascade with no hook makes the probe go red (the refuse-while-populated guard then blocks the delete). | 0.06–0.17 s |
| Subject: seed one row per `erasure: 'eraser'` store (308 seeded, 17 skipped: 11 host-global, 4 refused by their own validator, 2 with no PII field), export, erase, read back, export again | **49 deleted, 65 scrubbed, 191 survived, 3 seed failures**. Export went from 94 rows before erasure to 8 after. 9 erasers failed on synthetic rows. Witness: a store declared `eraser` with no eraser behind it survives. | 0.23–0.58 s |
| Boot + manifest, paid once for both probes | — | 5–8 s |

The org probe is held green in `test/proofline/probes.test.ts` (16 s wall, including the boot). The subject probe is a **measurement, not a gate**. Its rows are synthetic: the PII fields all hold the probe subject, and an eraser that selects rows on a value the probe cannot guess (a `kind`, a principal format, a resolver-linked key) leaves them in place. So the 191 survivors and the 9 failing erasers are leads to read per store. Each one is either:
- a missing hint in the declaration, which needs a declared "selector" field so the probe can build a real row; or
- a real gap.

Until survivors are triaged, the probe cannot replace adr1170 cases 8–12.

**Skipped by decision:** route access ceilings. Only 23 of 2,123 routes name a route-local guard, and access is decided in router-level middleware or inside handlers. A rule needs a route-declaration registry first, which will be a separate ADR.

**Still to do:**
- Retire each original test after two weeks of gates in which it agreed with the kit.
- Triage the subject-probe survivors, then add declared selectors so the subject probe can gate.
- Narrow Tracegate's manifest rule to `diffManifests` keys (P1 follow-up).
- Wire up adopters, DeckTalk first.

**Gap found, not fixed here (2026-12-08 review of #6687).** `deleteOrg` (`host/accessControlService.ts`) never consults the tenant legal hold, and the destructive-lane census (`test/destructive-lane-census.test.ts`) has no row for it. Only `retryFailedOrgDeletedHooks` skips held tenants. The census does not derive `deleteOrg`: it calls none of the census's primitives, and its hooks are not one of its seams. The org probe calls it only on a synthetic org in a probe tenant on `memory://`. The gap predates Proofline, and fixing it needs its own decision.

### P5 survivor triage (2026-12-08, #6710)

> **CORRECTION to the subject-probe row above:** 32 of the 191 survivors were a probe
> bug, not erasure gaps. A collection whose id function reads `tenantId` while its
> tenant function does not had the preset `tenantId` overwritten with
> `probe-<n>-tenantId`. The row then sat under a made-up tenant, where no eraser for
> `proofline-probe-tenant` could see it (the dashboard stores, `consent:record`,
> `notifications:prefs`, …). Fixed in `seed()`. Re-measured: **64 deleted,
> 82 scrubbed, 159 survived, 3 seed failures**. Export went from 128 rows to 9.
> 14 erasers threw.

The probe now traces each kv call during `eraseSubject`. A probe-only hook,
`__setSubjectEraserProbe`, names the eraser running, and the fan-out is sequential.
Each survivor gets one verdict:

| Verdict | Stores | Meaning | Disposition |
| --- | --- | --- | --- |
| not-reached | 19 | No eraser read a single row of the store | Findings, graded by confidence |
| partial-scrub | 19 | An eraser rewrote THIS row, but declared PII still holds the subject | Findings unless reviewed as by-design |
| blocked-by-throw | 34 | Never read, and the feature's eraser threw first | Artefact until re-probed |
| eraser-threw | 23 | An eraser read the store and threw | Artefact until re-probed |
| selector-unknown | 64 | Read, not written: the eraser selects on a value the synthetic row lacks | Owner to confirm. Not filed |

> **RE-MEASURED 2026-12-09 on main after #6691 (per-row eraser guard):** 66 deleted,
> 95 scrubbed, **144 survived**, 3 seed failures. The same 14 erasers still report
> FAILED (the guard records the malformed synthetic row, finishes, then throws
> `SubjectEraserRowError`), but they now read on past it: `blocked-by-throw` fell
> 34 → 6, `eraser-threw` rose 23 → 33, `partial-scrub` 19 → 23 (four
> `campaign-ops` stores the eraser now reaches), `selector-unknown` 64 → 63,
> `not-reached` unchanged at 19. The table above is the 2026-12-08 run; the
> findings doc is regenerated from the new one.

Findings to hand to owners: the full owner-addressed tables are in
[`docs/steward/PROOFLINE-PROBE-FINDINGS.md`](../steward/PROOFLINE-PROBE-FINDINGS.md),
generated by `backend/typescript/scripts/proofline-probe-triage.mjs`.

- **Not reached, no recorded path (low to medium):**
  - `kb:docrev`, `kb:enrichcache`, `kb:veccache` (kb). `eraseSubjectKb` walks collections → documents. Confirm these derived rows go with their document.
  - `whatsapp:dispatch`, `whatsapp:dispatch-sid`, `whatsapp:delivery-failure` (whatsapp). `recipient` is a phone, so the eraser may need an identity link first. Confirm a phone-keyed subject reaches them.
  - `collab:attachment`, `collab:attachment-bytes`, `collab:attachment-text`, `collab:turn:memory`, `extcollab:bound` (host collaborators).
  - `campaign-journeys:enrollment`, `cdp:segment-snapshot`: contact-keyed, linked identity.
  - `entity:sysidx`, `agent:tool-boundary-run`, `experiments:first-exposure`, `subject-knowledge`.
- **Catalog gap found while reviewing:** `analytics:replay-subject` is the pointer that erasure uses to reach `analytics:replay`. It declares no reference to that store, so neither the catalog nor this triage can see the path.
- **Partial scrub, unreviewed (16):** see the doc. Three were reviewed:
  - `access-members` `subject`: deliberate pseudonymous key.
  - `orgs:invite` `email`: erased only for an email-keyed subject.
  - `kanban:board` `ownerSubject`: probe shape artefact.
- **Robustness (14 erasers, real even though the rows are synthetic):** each throws on one malformed row (`x.map is not a function`, `reading 'map'` of undefined, an email validator). That throw ends the erasure for the whole feature, for that subject. A per-row guard would let one corrupt row fail alone. *(CORRECTED 2026-12-09: that guard landed in #6691, `subjectEraserRowGuard`. A corrupt row now fails alone, and the eraser still reports as failed. See the re-measure note above.)* Affected:
  - `erasePodcastsSubject`, `eraseSubjectAttestations`, `eraseCompensation`, `eraseSubjectConversations`, `eraseCrmSubject`, `eraseCrmTaskAssignees`, `eraseAssistantSubject`;
  - `eraseSubjectProjects`, `eraseSubjectStrategy`, `eraseBrandSubject`, `eraseCampaignOpsSubject`, `eraseCampaignIntelSubject`, `eraseSubjectPromptEntries`, `eraseComputerUseSubject`.

Next for the probe to gate:
1. Seed array- and object-typed fields by their declared shape, so the 57 blocked and thrown stores become readable.
2. Declare each store's subject selector, so `selector-unknown` can be decided.
3. Re-run the triage.

## P1 enforcement bar (2026-12-09, #6717)

**Decision.** The user decided on 2026-12-08 (~14:20 ET) that once P2 lands, gates pay
the ~+12.5% start-up phase recording, and that this "enables P1's selection rule to leave
shadow and go through Tracegate's normal auto enforce bar". #6717 implements that. It
trains strictly after P2 (#6690) has merged, which was the decision's condition.

**The bar P1 uses** is Tracegate's normal auto entry bar for the backend lane
(`entryBar(lane, 'p1')` in `scripts/tracegate.mjs`), judged on P1's own records:
- **Observations:** complete gates whose `p1-shadow-<host>.tsv` row judged at least half its
  files on a phase-split footprint. At least 20 of them, over at least 1 day
  (`LANE_ENTRY.backend`).
- **Audit:** reused P1 verdicts are re-run at the stricter of the lane's rate and P1's own:
  20% until P1's own observations span the default 14-day bar, then the lane's 5%
  (`select()` in `scripts/tracegate.mjs`). A young P1 in an old lane is therefore audited
  at 20%, not at the lane's 5%.
- **Misses** (`p1-misses-<host>.tsv`: files P1 would have skipped that failed). A `hole`
  suspends P1 on its own. A `flake` (passed alone at the same tree) never counts. Un-triaged
  misses suspend P1 when they occur in more than 2% of the gates observed over 14 days
  (ADR 1231's rate policy). The red recheck triages P1 would-be misses automatically: pass
  alone → flake, fail alone → hole.
- **Lane gate:** P1 selects only while the lane itself is in `enforce`; a shadow lane keeps
  P1 in shadow. `OPENWOP_TRACEGATE_P1=off|shadow|enforce|auto` overrides it.

**Why this differs from the P1 exit "miss ≤ 0.5%"** in the phase table: the exit is the bar
for calling P1 *done*, not the bar for entering enforce. In enforce, a miss still suspends
P1 (and is counted against the lane as well), and the audit re-runs a share of what P1
skips, so a missing dependency surfaces as a miss rather than as a silent pass.

**The open P1 gaps** (listed under "Shared with P1" in the E3 results): constant reads
(`ORG_DELETE_OWN_CASCADE`, `BACKEND_FEATURES`), the `_router` walk, and test-phase env
reads. Each is a known miss source. A miss from one is triaged like any other: a hole
suspends P1 until the gap is fixed in the recorder.

> **CORRECTED 2026-12-11 (#6717 review block at `688eda5c6e`; the user's Q3 decision).**
> Four parts of the bar above were too loose, and each could turn a red into a green:
> - **P1 has its own entry bar.** It needs at least 10 clean gates over at least 7 days
>   (`P1_ENTRY` in `scripts/tracegate.mjs`). The backend lane's 1-day early entry does
>   not apply to P1.
> - **Audit.** P1's reuses are audited at 20% while P1 is young. After that the rate never
>   drops below 10%; the lane's 5% never applies to P1.
> - **Misses.** ANY P1 miss in the 14-day window suspends P1. That includes untriaged
>   misses and recheck timeouts (verdict null); only a `flake` triage lifts one.
>   ADR 1231's 2% rate policy does not apply to P1.
> - **Uncertain means affected.**
>   - `invalidatesBoot(p1)` skips an absorbed start-up change only when the boot digest
>     is equal (`select --boot-digest`). The gate has no digest at selection time today,
>     so P1 absorbs nothing until P2's boot-once provides one.
>   - While the open gaps above are listed in `P1_OPEN_GAPS`, P1 never selects, not even
>     under `OPENWOP_TRACEGATE_P1=enforce`. It stays a shadow beside today's rule. An entry
>     is removed only by the PR that closes that gap in the recorder, with its own witness.
>
> **The cost condition is now code, not only train order.** The backend lane records
> phases by default only in a warm worker (`phasesByDefault`: `OPENWOP_TRACEGATE_WARM=1`,
> or `OPENWOP_TRACEGATE_BOOT=1` to force it on). So merging #6717 alone adds no cost.
