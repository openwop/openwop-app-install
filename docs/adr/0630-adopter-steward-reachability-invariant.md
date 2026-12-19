# ADR 0630 — The adopter/steward reachability invariant, enforced where "reachable" is decided

Status: Accepted — P0 + P1 implemented (2026-09-04); P3 mark + tier gate (2026-12-11; its one inCore exception, manual-tests, left core 2026-12-16); P1b/P1c/P1d, P2 open

Closes the decision half of issue #3627 (the `build` / `build:steward` split
proposal). Corrects ADR 0366 (a correction note is filed there). Grew out of
the KickTodo distribution build (ADR 0414, PRD §9).

## Context

#3610 fixed four build-chain gates that asserted steward-only conditions and
made `npm run build` unpassable in every shipped white-label bundle. #3627
proposed splitting the chain into `build` (adopter) and `build:steward`
(governance) so the next such gate has an obvious home. Taking a real
distribution through a real build then surfaced four more leaks, and none of
them is a build-chain gate:

| # | where the leak is | what a script split does to it |
|---|---|---|
| 1 | `App.tsx` lazy-imports feature pages DIRECTLY, bypassing the registry the distribution filter operates on | nothing — same module graph either way |
| 1b | `site` (and `settings-shell`) have NO registry id, so no manifest can name them | nothing — there is nothing to exclude them BY |
| 2 | `brand/defaults.ts` bakes `https://openwop.dev/` in as the shipped default | nothing — a default is a value |
| 3 | `check-branding.sh` greps the bundle for `Demo host` and matches prose | nothing — the gate is wrong about a correct build |
| 4 | `manual-tests` (a steward QA surface) sits in `bundles.json` `core`, "the substrate a distribution can never exclude" | nothing — the leak is in the tier model |

MEASURED on `82b803cc5` (`OPENWOP_DISTRIBUTION=kicktodo npm run build`, then
grep over `dist/`): the manifest of that day excluded `commerce`, `crm`, `docs`,
`forms`, `funnels`, `job-search`; all six shipped, three of them in the ENTRY
chunk; `openwop.dev` appeared in 11 chunks including four i18n bundles.
`gen-distribution --check` was green throughout — it validates the manifest,
and the manifest was fine.

MEASURED again on `2c6604f12` while building the gate (numbers the gate now
reports rather than anyone remembers): 42 out-of-registry `features/*` imports
across 14 files and 23 (file × feature) pairs; 29 further imports of CORE
features (permitted, see below); 75 feature→feature edges INSIDE
`src/features/` with no frontend closure check; `docs`, `podcasts`, `twin` have
frontend code and no `FrontendFeature` entry, so `no-sales` (which excludes
`docs`) drops its backend and ships `DocsPublicPage`. The `kicktodo` manifest
has since grown the commerce/crm/content/marketing bundles, so today it is
defeated by `forms`, `job-search`, `cad`, `app-builder` — a different four.
The gate prints the current set; this paragraph is a snapshot.

Instance 3 was worse than reported. `BRAND_DEFAULTS.instanceName` has been
`OpenWOP` since `a244b0253` (#260) purged demo branding; `Demo host` cannot
occur in an un-overridden build, so the check had been INERT on the thing it
existed to catch and could only ever match prose. And the stock default
compiles into every bundle whether or not `VITE_BRAND_INSTANCE_NAME` is set
(measured: `instanceName:"OpenWOP"` beside
`instanceName:Ze(Ne.VITE_BRAND_INSTANCE_NAME,…)` in the entry chunk), so no grep
over `dist/assets` can distinguish set from unset. The same is true of instance
2's `homeUrl`.

## Decision

**Adopt the invariant #3627 proposed; reject its instrument.**

> **INVARIANT.** Nothing a distribution excludes, and nothing steward-only, is
> reachable from an adopter's build.

"Reachable" is decided in three places that no single test can see, so the
invariant is enforced as three gates that each state it verbatim in their
failure message — the third must read as the same rule, not a third convention:

1. **Module graph** (static, before any build exists) — a `features/<id>`
   module may be imported only through the feature registry, because the
   ADR 0366 filter operates on the registry's static imports and nothing else.
   `scripts/check-feature-import-boundary.mjs`, in `npm run ci` beside
   `gen-distribution --check`. This is the layer that makes "instance #8" fail
   in steward CI rather than in an adopter's terminal.
2. **Bundle content** (post-build, over `dist/`) — for a manifest with an
   exclude set, no excluded feature's identifiable symbols appear in any chunk.
   Observable only in a built artifact, so it cannot be a unit test. Open.
3. **Tier model** (`gen-distribution --check`) — no steward-only feature in
   `core`. Needs a steward-only mark on the registry entry, which also gives
   layer 2 its symbol list. Open.

Instance 3 is NOT governed by the invariant and is fixed on its own merits
(P0 below): a gate that cries wolf gets skimmed, and in the run that found
these it was also carrying six genuine native-shell leaks.

### Layer 1 — the four verdicts

The gate scans every `.ts`/`.tsx` importer OUTSIDE `src/features/` (tests
excluded) for relative specifiers resolving into `src/features/<dir>/…`, maps
`<dir>` to its id through the frontend registry (`product-discovery` →
`discovery`) or, failing that, the backend registry (dir name = id), and
classifies:

| verdict | condition | why it is (or is not) a violation | fix |
|---|---|---|---|
| core | id ∈ `bundles.json` `core[]` | core is never excludable; the import defeats no manifest. Counted, not flagged | none |
| `excludable` | in the FE registry, not core | the import ships the feature regardless of the manifest. Message names the committed distributions that exclude it, or "any include-mode manifest that omits it" | route the public page/matcher through the registry (a `publicRoutes` seam) |
| `frontend-unregistered` | backend id, no `FrontendFeature` entry | the FE filter has nothing to remove; the UI ships while the backend is dropped | add the `FrontendFeature` entry |
| `unregistered` | in neither registry | outside the mechanism — nothing to exclude it BY | give it an id (separate PR) |

Imports of `features/registry.js` and `features/types.js` are the registry API
and are out of scope by construction.

### The allowlist is the backlog, not a bypass

`scripts/feature-import-boundary.allowlist.json` — one entry per (file,
feature) with `owner` (the ADR 0001 feature package; the repo has no
CODEOWNERS, so the package IS the owner), `why`, `since`, `tracking`. The gate
landed with every existing violation entered there rather than rewriting them
in the same PR: an empty gate that passes because everything was fixed at 2am
is not reviewable, and the allowlist is the reviewable artefact. It is
**shrink-only and exact**: an entry that matches no import FAILS the gate
(stale entries are how allowlists rot into fiction), and a new import not in
it fails the gate.

### P0 — instance 3, the instance-name check

The brand Vite plugin (which already emits `manifest.webmanifest` from the
resolved brand) now also emits `dist/brand-info.json`: the resolved
`productName` / `instanceName` / `primaryDomain` / `homeUrl` / `documentTitle`
/ `faviconSrc` and an `isDefault` map computed against `BRAND_DEFAULTS` in
TypeScript, never hard-coded in bash. `check-branding.sh` §5 asserts
`isDefault.instanceName === false`. Deterministic, minifier-proof, and it
cannot rot when a default changes because the default is read from the same
resolver that renders the sidebar (`WorkspaceSwitcher` → `brand.instanceName`).
A dist without the file is a hard error (exit 2), not a pass: a check that is
green on the wrong artifact is the failure mode the script exists to prevent.
Every value stamped is already in the bundle in plain text.

## Alternatives weighed

- **`build` / `build:steward` split (#3627 as filed).** Rejected as the
  instrument — see the table in Context: none of the five instances is a
  script-chain problem, and a split would have shipped with all of them intact.
  A home for future governance gates is still worth having; it is not this ADR.
- **Rewrite the 42 imports in the landing PR.** Rejected — the acceptance
  criterion on the bus was explicit and right: land RED with the backlog
  documented, so the review is of the gate and the backlog, not of a 30-file
  refactor that happens to make a new gate green.
- **An ESLint `no-restricted-imports` rule.** It can say "unregistered import";
  it cannot say "and `kicktodo` excludes it", because that needs the manifests
  and `generate()`. The actionable message is the point.
- **Grep the bundle for the resolved instance name (instance 3).** Measured
  impossible: the default literal is in every bundle. Asserting on the
  minified `coalesce(env.X, default)` shape would work today and go silently
  inert on the next minifier change — the exact class the old check was in.
- **Fold the frontend cross-feature edges into layer 1 now.** 75 edges,
  ADR 0194's concern (`dependsOn` closure exists for the backend only). Folding
  them in would triple the allowlist without a closure model to grade them
  against. Recorded as P1b, not silently claimed or silently excluded.

## Trade-offs

- The gate is repo-root (`scripts/`), not in the frontend `build` chain, because
  it reads `distributions/` and `gen-distribution.mjs`. Adopters still ship
  those files (the frontend `prebuild` runs the generator), but the gate is
  steward governance and belongs in `npm run ci` — which is also what #3627
  asked for.
- Core imports are permitted. If a feature later moves OUT of core, its
  out-of-registry imports become violations at that moment, which is correct:
  the move is what makes them defeat something.
- `brand-info.json` is a new public static file. It discloses nothing the
  bundle does not already carry.

## Phases

| Phase | Scope | Status |
|---|---|---|
| P0 | instance 3: `brand-info.json` emission + `check-branding.sh` §5 on the resolved value; `check-branding-instance-name.test.ts` pins the false positive gone, the inertness gone, and missing-file = error | implemented 2026-09-04 (this ADR's PR) |
| P1 | layer 1 gate + allowlist + `ci.sh` wiring; `check-feature-import-boundary.test.ts` pins each verdict, the exact-allowlist contract, and the SABOTAGE (real tree, empty allowlist, real entry point → red naming a real import and a real distribution) | implemented 2026-09-04 (this ADR's PR) |
| P1b | frontend feature→feature closure (75 edges) — the ADR 0194 `dependsOn` model applied to `src/features/**` | open |
| P1c | `site` and `settings-shell` get registry ids | open — separate PR, the gate flags them |
| P1d | `docs`, `podcasts`, `twin` get `FrontendFeature` entries | open |
| P1e | the 42-import backlog burned down (a `publicRoutes` seam for App.tsx's anonymous pages; artifact-renderer seams for chat's cad/app-builder imports) | open — the allowlist IS the tracker |
| P2 | bundle-content gate over `dist/` | open |
| P3 | tier-model gate: steward-only mark + no steward-only feature in `core` (`manual-tests`, `tutorials` first) | open |
| — | instance 2 (`homeUrl` default): decide whether the shipped default is neutral / adopter-required (fail loudly) rather than the steward's domain | open, not sequenced here |

> **Progress note, 2026-12-11 (core-shrink G4, ADR 1241 Wave 0): P3's mark and
> tier gate exist; the tier gate holds one recorded exception.**
> - **The mark.** It lives in `distributions/bundles.json` `stewardOnly`
>   (`{ <id>: { why, inCore? } }`), not in each `feature.ts`. The catalog is what
>   `gen-distribution` reads, and a catalog entry needs no change to the
>   `BackendFeature` / `FrontendFeature` types. `manual-tests` is the first and
>   only id.
> - **Tier gate** (`checkStewardOnly`, inside `checkBundleCatalog`). A
>   steward-only id may not be core unless it carries an `inCore` reason. That
>   reason is the exact backlog: `manual-tests` is core today, and ADR 1241 Wave 1
>   moves it out. An `inCore` on an id that has left core is stale and fails. A
>   steward-only id may not sit in a sellable bundle.
> - **Adopter manifests.** `generate()` refuses any manifest that does not
>   exclude a non-core steward-only id, including a manifest that excludes
>   nothing. The only exemption is upstream's own `default`.
>   - **CORRECTED 2026-12-11 (#6779 review).** This note first exempted
>     `default` everywhere, as "the steward's own build". In a fork, though,
>     `default` is the fallback build of an adopter that has no manifest, and
>     the white-label zip ships it. So `default` is now covered when
>     `scripts/lib/fork-signal.mjs` says the tree is a fork. That is the same
>     helper G5 uses (adopter paths, `core-delta.json`, or a `<dir>/upstream.json`
>     pin).
>   - This bites nothing today, because `manual-tests` is still core. It starts
>     to bite in the PR that moves `manual-tests` out of core.
>   - **UPDATE 2026-12-16 (ADR 1241 P5 Wave 1):** that is the change that
>     records this note. `manual-tests` is standalone, the inCore ledger is empty (ceiling 0), and
>     the exclude-mode `slim-proof` manifest now excludes it.
> - **The inCore backlog is exact.** `scripts/steward-only-incore.ledger.json`
>   lists the steward-only ids allowed to stay core. It is shrink-only: a
>   ceiling record per change, compared with `origin/main`. The ids carrying
>   `inCore` must equal it, so a new steward-only id cannot arrive already
>   excepted.
>   - **CORRECTED 2026-12-11 (#6779 review).** "Shrink-only" was not enforced at
>     first. The check required the size to equal the last record and kept
>     `origin/main`'s records as a prefix. So a PR could append
>     `{ count: 2 }` together with a new `inCore` id and pass.
>   - Now no ceiling record may be higher than the record before it, and a
>     test shows an appended raise going red.
> - **Not done:**
>   - Sub-module marks: the structured-handoffs evidence route, the 25
>     walkthrough spotlights, the tutorial contents. Each needs a runtime split,
>     not a catalog entry.
>   - P2's symbol list.
>
> Test: `backend/typescript/test/core-shrink-g4-steward-only.test.ts`.

> **Progress note, 2026-12-10 (core-shrink S8, ADR 1241 Wave 0).** P1d and P1e
> moved, P1c did not.
> - **P1d:** `docs` and `podcasts` now have `FrontendFeature` entries
>   (`features/docs/routes.tsx`, `features/podcasts/routes.tsx`). Each declares
>   only `publicRoutes`, so `no-sales` now drops their UI along with their backend.
>   `twin` is still open: `AgentTwinPanel` is a panel inside the agent workspace's
>   Integrations tab, not a tab, so `agentWorkspaceTabs` does not fit it. It needs
>   a panel slot, and that changes the panel from a static import to a lazy one.
> - **P1e:** App.tsx's anonymous pages for commerce (`/store`), forms (`/f`),
>   funnels (`/fn`), crm (`/book`, `/sign`), job-search (`/verify`), podcasts
>   (`/pod`) and docs (`/docs`, with its canonical-spelling redirect) now resolve
>   through `findFeaturePublicRoute`. `render` takes the matched location. That
>   answers the open question below: the public mount list is the registry's
>   `publicRoutes`, which is not entitlement-guarded, the same posture these pages
>   had in App.tsx. The allowlist dropped 7 entries.
>   `chrome/__tests__/featurePublicRoutes.test.tsx` pins each page's owner and
>   props, checks that no two features accept the same path, and checks that no
>   feature accepts a host public path. Those checks are why moving the branch in
>   the cascade changes nothing. A `globalOverlays` slot now carries the tutorials
>   hint, which App.tsx used to import directly.
> - **Still open:** `site` and `settings-shell` (P1c). `site` is frontend-only and
>   untoggled, so giving it a registry id makes gen-distribution's always-on rule
>   put it in `core`. That is a catalog decision for ADR 1241, not a mechanical
>   move. The `sharing` (core) and `orgs` invite pages also stay in App.tsx.
>   `PublicShell`'s `getDocsNav` import stays on the allowlist, reclassified from
>   "frontend-unregistered" to "excludable".

> **Extension note, 2026-11-27 (#6288): a feature-declared public chrome.** A
> second registry seam beside `publicRoutes`, for the same reason: the public
> shell must never import a feature. `FrontendFeature.publicChrome` is an array
> of `{ match(pathname), Header?, Footer? }`. `App.tsx` resolves the first
> match from `FRONTEND_FEATURES` on each location change and passes it to
> `PublicShell` (`chrome/publicChrome.ts`). A match replaces the header's
> contents and the footer's contents, inside the shell's own `<header>` and
> `<footer>`. It cannot remove the skip link, `<main>`, the error boundary,
> confirm, toasts, the live region or the page-action slots. It cannot remove
> the **legal row** either: the brand-resolved `PRIVACY_HREF` link, plus
> "Privacy choices" where the brand links the footer to the built-in page's
> choice section (ADR 1153 D7; same rule as the consent banner's footer link).
> Declarations are compared for overlap **only with each other**, never with
> the app's own routes, because claiming `/sign/…`, `/shared/…` and `/f/…` is
> the slot's purpose (`chrome/__tests__/publicChrome.test.tsx`). `Header` and
> `Footer` are meant to be `lazy(...)`, rendered under `<Suspense>`, since the
> declaration ships in the entry chunk. No wire change and no new
> authorization: the slot changes chrome, never which page renders or who may
> see it. Deferred: a stock "minimal" chrome a brand key could apply to the
> host's own token pages. Asked for by an adopter (CasaVoga) that sells under
> each customer firm's name.

## Open questions

- Whether `publicRoutes` on a `FrontendFeature` can serve anonymous visitors
  without the entitlement guard, or whether the registry needs a second,
  unguarded mount list. Decides P1e's shape.
- What "identifiable symbols" means for P2 without a per-feature manifest of
  exported names — the steward-only mark from P3 may be the cheapest source.
- Whether the shell-catalog i18n imports in `i18n/resources.ts` (comments,
  cad, campaign-studio) should follow the feature into exclusion or are
  legitimately shell-owned strings.

## Falsifiability

If the gate is ever green on a tree where a committed manifest excludes a
feature whose page is reachable from `App.tsx`, layer 1 is wrong. The sabotage
test exists so that claim is checked on every run, not asserted once.
