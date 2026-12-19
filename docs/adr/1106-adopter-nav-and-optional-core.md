# ADR 1106 — Adopter navigation and an optional core

Status: Accepted (2026-11-12). The user accepted the recommended answer to all
five open questions (recorded at the end). Nothing is built yet.

> **2026-12-08:** P1 shipped in #5903. **P2 (D2, the adopter menu layer) is ADR 1236
> PR 1.** ADR 1236 §4 sets the delivery order for P2–P5, and its "PR 1 as built"
> note records where the build differs from D2 (copy keys resolve in the `nav`
> namespace, not `adopter-menu`).

Requested in openwop/openwop-app#5786 (CasaVoga's review of the signed-in app as a
white-label adopter), tracks 2 and 3. Track 1 (nav defects) shipped as #5791.
Track 4 (an operator tier separate from the firm's admin) is an authorization
change and gets its own ADR. Builds on ADR 0139 (configurable navigation), ADR
0366 (distribution manifests), ADR 0820 §8.2 (re-adding a retired toggle) and ADR
1031 (the adopter feature seam). Host-internal: no run-event field, capability,
event type or endpoint contract changes, so no RFC is needed.

## Context

An adopter ships its own product on this app. Today it cannot shape the menu its
customers see, and cannot leave out features it does not sell.

**The menu.** `resolveNav` (`frontend/react/src/chrome/navConfig/resolveNav.ts`)
overlays two `MenuConfig` layers, `tenant ← user`, on the declared
`FEATURES[].nav`. Two gaps:

1. **Entries without a `featureId` cannot be hidden.** Step 2 of `resolveNav`
   skips `hidden` for them ("moved but never hidden", `types.ts` `ItemOverride`).
   That covers Work patterns, Brand, Projects, Workflows and about 30 admin
   entries.
2. **There is no adopter layer.** The `tenant` layer is stored per workspace, so
   every new customer workspace starts from the stock order and groups.

CasaVoga works around both locally (`adopter/navDefaults.ts`, its ADR CV-0186):
`adoptNav` rewrites the declared features before `NavConfigProvider` resolves
them. It has three lists: PLACE (group and order), HIDDEN (drop the menu entry, keep
the route) and OPERATOR (superadmin only). It needs one edit to a shared file.

**The core was already reclassified once.** ADR 0820 §8 (owner request,
2026-10-05) took core from 61 to 50:
- it moved evals, model-router, environments, code-exec, scheduled-agent-chats,
  chat-widget and chat-deployment into bundles;
- it decided to fold ambient-work-graph into workflow-author (§8.4, not yet done);
- it decided to **keep goals, proposals and task-deck in core** (§8.5);
- it deferred splitting assistant, cms, media and entities into sub-toggles to a
  later phase (§8.5).

This ADR extends that method, and does not overturn those decisions without
the user's say (Q5).

**The core today.** `distributions/bundles.json` has 55 features in `core`.
`scripts/gen-distribution.mjs` (`alwaysOnFeatureIds`) treats a backend feature
with no `toggleDefault:` as always-on, and always-on features must be in core.
A per-feature audit of the 29 features the issue names (all 29 are in core)
found:

- **7 already have a toggle:** developer-tools, usage-analytics, consent,
  marketplace, entities, walkthroughs, billing. The always-on rule does not hold
  them in core.
- **12 had a toggle that was retired.** `RETIRED_TOGGLE_IDS`
  (`backend/typescript/src/features/index.ts`) erases each one's stored overrides
  on every boot: ambient-work-graph, intent-ledger, task-deck,
  memory-auto-extract, profile-memory, cms, publishing, chat-export,
  interactive-artifacts, channels, brand, developer-keys. Re-adding a toggle
  under the same id would wipe every tenant's "off" at the next boot. ADR 0820
  §8.2 is the precedent for taking an id off the list. cms used new ids
  instead.
- **The distribution gate checks `dependsOn` only, never imports.** Excluding a
  feature removes its registry entry, but code that core imports still ships with
  its routes unregistered. Examples:
  - core `middleware/auth.ts` verifies developer keys on every request;
  - `host/exchange/persistExchange.ts` calls memory-auto-extract;
  - `host/exchange/dispatchTurn.ts` records usage with no toggle check;
  - the entities kernel holds every CMS page.
- **Several nav entries live in core `CORE_FEATURES`**, so a distribution cannot
  remove them: Heartbeat, Free tier, Runtime posture, Walkthroughs, Appearance,
  API keys. Others have no frontend package at all, because their UI is core chat
  code (intent-ledger, task-deck, chat-export, interactive-artifacts).

## Decision

### D1 — Every menu entry can be hidden from the menu

`hidden` applies to every entry. Hiding is presentation only:
- the route still resolves;
- its toggle, tier, scope and server checks are unchanged;
- the feature-toggle hard gate still runs first, so `hidden: false` never reveals
  a disabled feature.

A small **lock set** stays visible so a menu can always be repaired:
`nav.lockVisible: true` on Settings and Menu settings (Q1). A locked entry can
still be moved.

The rename: the `ItemOverride.hidden` doc and the resolver comment change from
"never hidden" to "hidden unless locked". The menu editor shows the hide switch
on every unlocked entry.

**Migration.** A stored `hidden: true` on an always-on entry is ignored today and
would start applying. The editor never offers that switch on such a row: it shows
an "Always on" chip instead (`MenuSettingsPage.tsx` `ItemRow`). But one path does
leave such rows behind. An entry hidden while it still had a toggle, whose toggle
was later retired (`RETIRED_TOGGLE_IDS`: cms, publishing, brand and others), still
carries `hidden: true` in the stored layer, and D1 would hide it again. So P1
first counts, read-only, the `menu-config` rows with `hidden` on a
no-`featureId` path. If any exist, P1 clears them in an app migration instead of
reviving a choice made under a different rule.

### D2 — An adopter base layer below the workspace

`resolveNav` gains a third layer. The merge order is **`adopter ← tenant ← user`**.

It is the same `MenuConfig` model, so there is no new data shape. An adopter can:
- re-home entries, including into Pinned;
- reorder them;
- hide them;
- rename, reorder and add headers.

A workspace's own edits and a person's personalization still layer on top.
"Reset menu" in Menu settings resets to the adopter layer, not to the stock menu.

**Where it is declared:** the ADR 1031 adopter seam. Add one row to the 1031 D1
table:

| What | Path | Owner |
|---|---|---|
| Adopter default menu | `frontend/react/src/adopter/menu.ts` exporting `ADOPTER_MENU: MenuConfig` | adopter |

How it is loaded, and what it holds:
- An eager glob loads it, the way `features/adopterFeatures.ts` loads adopter
  routes. When the file is absent, the layer is `EMPTY_MENU_CONFIG`, and the stock
  build is byte-identical.
- It is data, not a function. CasaVoga's PLACE and HIDDEN map onto it directly.
- Its OPERATOR list does not: that is authorization, which track 4 decides.

**Entries can be renamed, in the adopter layer only.** *(Added 2026-11-11, before
decision, from #5793 part 4.)* The adopter layer's `ItemOverride` may carry
`label`, `labelKey`, `hint` and `hintKey`, with keys in the adopter's
`adopter-menu` namespace. Today the host's `labelKey` wins over any literal, so
a rename needs its own key. The workspace and personal layers stay unable to
rename entries, as today. A rename should ship together with the page's own
wording (ADR 1107 D3). A menu entry called "Needs you" over a page titled
"Inbox" is worse than no rename, which is why CasaVoga has held back exactly
that rename.

**Header labels translate.** `HeaderDef` gains an optional `labelKey`, resolved in
the adopter's i18n namespace (`adopter-menu`, loaded by the 1031 i18n glob). A
literal `label` still wins, as today.

**Rejected:** a `menu` block in `distributions/*.json`. Those files are
upstream-owned and overwritten by the white-label sync, and a menu is the
adopter's product decision. A first-party distribution such as KickTodo uses the
same adopter path as everyone else.

### D3 — A feature leaves core only when it is safe to switch off

A feature moves from `core` to a bundle (or standalone) only when all four hold:

1. **It has a toggle** that is not in `RETIRED_TOGGLE_IDS`. The two ways in:
   - remove the id from the list under ADR 0820 §8.2, recording why;
   - or use a new id.
2. **Everything that reaches it degrades when it is off.** That covers `dependsOn`
   and import edges alike: core and other features check the toggle, or tolerate
   an empty result. The gate enforces it (D4).
3. **Its UI in core code is gated on the toggle:** chat-header buttons, dashboard
   tiles and any `CORE_FEATURES` nav entry get its `featureId`.
4. **The stock distribution keeps it on** (toggle default on, Q4), so no existing
   workspace changes. An adopter leaves it out with `exclude` in its distribution,
   or turns its toggle off.
> **Correction note (2026-12-10, ADR 1241 U1) — D3.1 is amended.** The user
> accepted ADR 1241's decision U1: core is the set **reachable from the boot and
> entry graph**, not "a feature with no toggle". Build scope (reachability plus
> the D4 import closure) and the runtime switch (a toggle) are separate axes. A
> toggle is still required to **sell** a feature (ADR 0820 §1,
> bundle-ids-are-toggle-ids) or to switch it off in a **live** deployment, but a
> feature may leave core for build-only exclusion (standalone, or a
> `sellable: false` grouping) without one, once D4 closure and a
> distribution-aware eraser set hold. Without this, ten retired ids would each
> need the ADR 0820 §8.2 procedure merely to be left out of a build. D3.2–D3.5
> stand. Source: `.git/probes/core-review/SYNTHESIS.md` §3 U1, §4 D-i.
> Enforced since core-shrink G2 by `gen-distribution --check` (ADR 1241 D6
> implementation note, `scripts/core-reachability.ledger.json`).

5. **ADR 0820's mover rules apply:**
   - its `requireOrgScope`-only routes move to `authorizeOrgScope`;
   - its tools, surfaces and daemons resolve through `resolveOne` (§8.2);
   - the §6 deploy order holds: prod `PLAN_FEATURES.free` lists the id BEFORE
     the build that moves it ships, or the feature locks with no price.

### D4 — The distribution gate checks import edges

`gen-distribution.mjs` adds an import-closure check: no module that stays in the
build may statically import an excluded feature's package, unless the import
site is listed as toggle-guarded. The list is shrink-only, and each entry names
the guard and its test. Without this, D3.2 is a promise. With it, an excluded
build that still calls a dead package fails at generation, not in production.

> **CORRECTED 2026-12-08 (P3, ADR 1236 PR 9) — three points where the code
> overruled the text above.**
> - **Dynamic imports are edges too.** "statically import" is too narrow: esbuild
>   inlines an `import('…')` into the one backend bundle, and vite ships it as a
>   chunk, so it carries the package exactly like a static import. The check reads
>   both. Imports erased at compile time (`import type`, all-`type` clauses) are
>   not edges.
> - **The list holds a backlog, not only guarded sites.** MEASURED on `85adbdf78`:
>   444 edges into excludable or audited features. 27 are guarded (dashboard
>   tiles, `owningFeatureToggle` plus `resolveTiles`, fail-closed). The other 417
>   are not guarded. A list of guarded sites only would fail generation for both
>   committed proof manifests today, and for every adopter manifest
>   (casavoga, kicktodo, decktalk and others) at its next sync. So the list
>   follows ADR 0630 layer 1's precedent. A **guarded** entry names its guard and
>   its test, as decided. A **backlog** entry is known and unguarded: generation
>   lets it pass and prints it as still shipping the package. An edge that is
>   **not listed** fails generation. `--check` fails on any new edge, and on any
>   listed edge that no longer exists. "Shrink-only" is a ceiling the size must
>   equal, and a raise must append a reason.
> - **Frontend shell importers stay with ADR 0630 layer 1.** On the frontend the
>   check reads importers inside `src/features/` and `src/adopter/` only.
>   `App.tsx`, `chat/` and `i18n/` are already gated by
>   `check-feature-import-boundary.mjs` and its own allowlist. The backend is
>   read whole. Edges along a declared `dependsOn` are skipped, because the
>   dependsOn closure already refuses a manifest that drops the target and keeps
>   the importer.

### D5 — What moves, in three groups

From the audit (verdicts re-checked at implementation time):

| Group | Features | Work |
|---|---|---|
| **A — easy** | structured-handoffs, manual-tests, developer-tools, heartbeat-admin, runtime-posture, managed-tier-admin, tutorials | Toggle (new id, or off `RETIRED_TOGGLE_IDS` per 0820 §8.2), gate the daemon or `App.tsx` mount where there is one, `featureId` on its nav |
| **B — dependents first** | team-intent-ledger, profile-memory, usage-analytics, consent, channels, marketplace, portability, interactive-artifacts, walkthroughs | Each dependent degrades first. Examples: publishing's consent read; `dispatchTurn`'s usage write; the paywall's lazy marketplace import; the walkthrough player in core shell |
| **Already decided by ADR 0820 §8** | ambient-work-graph (§8.4: fold into workflow-author); goals, proposals, task-deck (§8.5: keep in core) | ambient-work-graph follows the fold, which removes its separate entry. The other three stay in core unless the user overturns §8.5 (Q5); their entries become hideable under D1 either way |
| **C — substrate, stays in core** | intent-ledger, memory-auto-extract, developer-keys, cms, publishing, brand, chat-export, entities, billing | Not removable without splitting service from surface. Their menu entries become hideable (D1) and, for operator surfaces, superadmin-only (track 4), which is what an adopter needs from them |

> **DONE 2026-12-17 (ADR 1241 P5 Wave 2, W2d1; user decision Q15): group B's
> `consent` left core as a standalone feature.** Its dependent degraded first:
> publishing reads visitor consent through `host/consentSeam.ts` (S10), which
> denies every non-essential purpose when the feature is absent. Its toggle
> keeps its default (OFF). The nine features that import the consent store
> declare `buildRequires: ['consent']` (build scope only; see the ADR 1241 note
> for why not `dependsOn`).

> **DONE 2026-12-18 (ADR 1241 P5 Wave 3, w3ch): group B's `channels` left core
> for the sellable `team-collaboration` bundle.** Its dependents degraded first: the
> agent-label resolver it registered for every surface is the host default
> (`host/subjectDisplay.ts`), and scheduled-agent-chats checks channel membership
> through `host/channelAccess.ts` instead of importing the feature. Its toggle is
> back, default ON, off `RETIRED_TOGGLE_IDS` (ADR 0820 §8.2).

> **DECIDED 2026-11-12 (Q5):** the user moved **goals** and **task-deck** into
> group B, overturning ADR 0820 §8.5 for those two. **proposals** stays in core
> (a protocol and host surface, ADR 0820 §8; ambient-work-graph imports it). The
> row above is kept as written; this note is the change.
>
> **CORRECTED 2026-12-17 (ADR 1241 P5 Wave 2, w2b1): interactive-artifacts is a
> split, not a whole move.** Its `interactive.*` artifact-type registration is
> substrate (BI emits `interactive.chart`; the renderers are core chat), so it moved
> to `host/interactiveArtifactTypes.ts` and stays in every build. Only the producer
> half (the Visualizer's tools and packs) left core, for the `canvases` bundle.
> **usage-analytics is a split too:** its per-turn writer (`recordUsage`, the
> `usage:rollup` store) moved to host in S10.3 (#6734). The dashboard half (route,
> page, tiles and client) left core for the `governance` bundle on the user's
> "aggressive Wave 2" decision of 2026-12-17.

Group C, case by case:
- **cms and publishing:** they serve the public site and `/` (ADR 0027).
- **brand:** it is the white-label identity (ADR 0170).
- **entities:** its kernel stores CMS pages.

  > **Correction note (2026-12-17, ADR 1241 U4, core-shrink W2c):** entities no
  > longer stays in core. Its kernel (services, adapter, index, sweep, eraser) is
  > in `host/contentKernel/`, so CMS pages are host rows; the product half left
  > for the `content` bundle. See the W2c addendum below.
- **developer-keys:** auth verifies them on every request.
- **chat-export:** it owns `authorizeConversationRead`.
- **billing:** it is already toggle-gated and off by default, but it owns the
  Stripe webhooks and entitlements, so it stays in core as a package while its
  surface stays behind its toggle.

> **Correction note (2026-12-10, ADR 1241 U2, U3, U4) — group C is no longer
> all "stays in core".** The user accepted three of ADR 1241's core-review
> decisions:
> - **U2:** memory-auto-extract leaves core **together with profile-memory**
>   (whose `ProfileMemoryTab` holds its consent switch), once the
>   exchange-observer seam in `persistExchange.ts` exists. Moving profile-memory
>   alone (group B as written) would orphan the grant switch.
> - **U3:** billing (with portability) leaves core into a non-sellable
>   `monetization` grouping in the core-shrink program's Wave 2, after
>   `stripeApi` moves to host, an account-deletion hook seam replaces the
>   `routes/account.ts` import, its daemon start leaves `index.ts`, and
>   marketplace is split.
> - **U4:** entities (its kernel moves to `host/`) and publishing (the shell and
>   document door move to `host/`) are split service-from-surface, reopening
>   Decision 2 below for those two. The cms editor split stays deferred.
> developer-keys, cms, brand and intent-ledger stay core. The bullets above
> stand as the 2026-11-12 reasoning; this note is the change.

> **Correction note (2026-12-17, ADR 1241 P5 Wave 2) — chat-export is split too.**
> Its reason above ("it owns `authorizeConversationRead`") stopped holding when
> core-shrink S10 (#6733) moved that predicate to `host/conversationExportAccess.ts`
> and the transcript renderer to `host/transcriptRenderer.ts`, with behaviour
> unchanged. That is the service-from-surface split Decision 2 deferred: the
> substrate half stays in `host/`, and the product half (the export and import
> routes, the importer, save-as-Document and its chat tool) leaves core for the
> non-sellable `chat-extras` grouping with a default-ON toggle. This one is not a
> user U-decision; it is the Wave 2 plan (core review SYNTHESIS §5) the release
> manager assigned on 2026-12-17, so the user can still reverse it before it merges.

The issue's suggested true core is right in spirit. The difference is that
"Website product" is substrate here, so an adopter hides those entries rather than
removing them.

## Alternatives

- **An explicit `hideable` flag per entry** (issue option b) instead of D1's
  default plus lock set. Rejected: about 100 entries would need it, and the rule
  would invert again with each new feature. A short lock set is the smaller list.
- **Keep CasaVoga's `adoptNav` function as the seam.** Rejected: code that
  rewrites `FEATURES` can change tier or authority by accident, and it bypasses the
  resolver's tests. A data layer through `resolveNav` cannot.
- **Move every listed feature out of core at once, default off.** Rejected: group
  C would break the public site or auth, and default-off changes every existing
  workspace.

> **P1 MEASURED 2026-11-14 (read-only, production, the user's go):** the `navigation-settings:config`
> collection holds **0 rows** in production. That is against a floor of 224,266 `hostext:` rows, and
> no namespace other than analytics mentions "menu" or "navigation". No workspace or person has
> ever saved a menu layout there, so no stored `hidden` can come back, and P1 ships **no clearing
> migration**. Read in a `READ ONLY` transaction through the Cloud SQL proxy on a checked local
> port; the DSN was deleted afterwards. Only aggregate counts were read. Another deployment's
> database (a white-label adopter's) is its own to count: a non-zero count there means an entry
> hidden under an old toggle reappears hidden, the bounded effect D1 describes.

## Phases

| Phase | What | Tests / witnesses |
|---|---|---|
| P0 | This ADR, Proposed | — |
| P1 | D1: hideable entries, lock set, editor switch, read-only migration count (and a clearing migration if non-zero) | `resolveNav.test.ts`: a no-`featureId` entry hides; a locked entry ignores `hidden`; a disabled feature stays hidden under `hidden:false`. Menu editor test: the switch appears on unlocked entries. Sabotage: restore the old skip and the first case reds |
| P2 | D2: the `adopter` layer, the glob loader, `labelKey`, reset-to-adopter | Resolver: three-layer precedence (user beats tenant beats adopter); an absent file equals today's output byte for byte (the existing parity test). A fixture adopter menu in a build proves the glob, the way ADR 1031 P1 did. Then CasaVoga drops PLACE and HIDDEN for `ADOPTER_MENU` |
| P3 | D4: the import-closure check in `gen-distribution.mjs` | Script test: a fixture core module importing an excluded package fails generation; a listed guarded site passes. Run on today's tree, it must list the known edges (developer-keys in auth, memory-auto-extract in persistExchange, and so on) |
| P4 | Group A, one PR per two or three features | Per feature: toggle resolves on and off; off removes its nav and returns its routes 404 through `requireFeatureEnabled`; its daemon does not start. `RETIRED_TOGGLE_IDS` edits carry the 0820 §8.2 note. A distribution excluding the group builds and passes `check-whitelabel-build.sh` |
| P5 | Group B, one dependent seam at a time, then the move | Per seam: a route-level test with the feature off showing the dependent's degraded behaviour (empty, not 500). P3's check list shrinks with each |

> **P3 SHIPPED 2026-12-08 (ADR 1236 PR 9, #5786).** The check is
> `scripts/lib/distribution-import-closure.mjs`, called from `generate()` and
> `--check` in `scripts/gen-distribution.mjs`. The list is
> `scripts/distribution-import-closure.allowlist.json`: 444 sites in 67 feature
> groups, each group with a reason. `auditCore` names 29 core features: groups A,
> B and C, goals and task-deck (Q5), ambient-work-graph, and `data-health`
> (ADR 1236 N5). The test is
> `backend/typescript/test/distribution-import-closure.test.ts`. It covers a
> fixture core import of an excluded package (fails), a listed guarded site
> (passes), the shrink-only ceiling, and today's tree yielding exactly the list.
> The edges named in P3 are listed: `middleware/auth.ts` × developer-keys,
> `host/exchange/persistExchange.ts` × memory-auto-extract, and
> `host/exchange/dispatchTurn.ts` × usage-analytics. See the D4 correction for
> how the list differs from the decision text.
>
> **CORRECTED 2026-12-09 (#6704 review).** The first scanner read edges with a
> regex. A comment, or a type with no closing semicolon, could swallow the real
> import after it, and the scanner then missed that import. The reviewer
> reproduced three such misses, though today's tree had none. The scanner now
> walks the TypeScript AST, and the three shapes are test fixtures. Re-measured
> on the AST: the same 444 sites (27 guarded, 417 backlog). `--check` also
> compares the ceiling records with the copy on `origin/main`, so a record can be
> appended but never edited or removed. **Follow-up, not done:** a guarded site is
> keyed by file and feature, not by line, so a second, unguarded import of the
> same feature in a file already listed as guarded passes unseen.

> **CORRECTION 2026-12-10 (core-shrink S1, ADR 1241 Wave 0): the P3 known edge
> "memory-auto-extract in persistExchange" is cut, and so is the unlisted
> chat-autotitle one beside it.** `host/exchange/persistExchange.ts` now holds a
> `registerExchangeObserver` seam (an `afterExchange` hook and an awaited
> `onConversationClose` hook, called in registration order, errors not caught,
> exactly the old bare calls). chat-autotitle and memory-auto-extract register
> from their own `feature.ts`; core imports neither. With nothing registered both
> notifiers are no-ops. Pinned by `test/core-shrink-s1-exchange-observers.test.ts`.
> Group C membership is unchanged by this note: the seam makes the move possible,
> it does not make it (that is U2, after S1).
>
> **CORRECTED 2026-12-11 (#6704 merged with main at b17e28103c).** The P3 list
> above is now 439 sites, not 444. Seven are gone: the S1 edge above, the five
> `src/index.ts` boot and daemon edges that core-shrink S7 (#6751) moved into
> their features, and `routes/registerAllRoutes.ts` × publishing (S10.5). Two
> surfaced: core-shrink S8 gave docs and podcasts frontend registry entries, so
> `site/BlogPostPage.tsx` × docs and `projects/ProjectDetailPage.tsx` × podcasts
> are now edges into excludable features. Both are backlog. The ceiling record
> says the same.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6746): 432 sites.** Core-shrink
> S4's second half (#6746) moved the app-migration bodies into their features.
> `host/appMigrations.ts` keeps the slots and no longer imports advisory-board,
> commerce, crm, dealers, priority-matrix, sales-maps or strategy, so those 7
> sites are gone. None was added.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6758): 430 sites.** Core-shrink
> S9 (#6758) added the account-deletion hook seam. `routes/account.ts` no longer
> imports billing or consent, so those 2 audited-core sites are gone. Group C
> membership is unchanged.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6747): 427 sites.** Core-shrink
> S3 (#6747) put the model route behind a seam. `host/conversationExchange.ts`,
> `host/conversationToolLoop.ts` and `host/exchange/dispatchTurn.ts` no longer
> import model-router, so those 3 sites are gone.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6748): 424 sites.** Core-shrink
> S5 (#6748) put documents behind a document-source seam. `host/artifactProjection.ts`,
> `host/runArtifactStore.ts` and `routes/artifactTypeSeam.ts` no longer import
> documents, so those 3 sites are gone.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6749): 422 sites.** Core-shrink
> S6 (#6749) added the `discoveryFacets` seam. `routes/discovery.ts` no longer
> imports cdp or goals, so those 2 sites are gone.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6734): 421 sites, and the P3
> known edge "usage-analytics in dispatchTurn" is cut.** Core-shrink S10.3 (#6734)
> moved `recordUsage` and the `usage:rollup` store into `host/`, so
> `host/exchange/dispatchTurn.ts` no longer imports usage-analytics. The P3 test
> no longer expects that site. Group B membership is unchanged by this note.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6757): 415 sites.** Core-shrink
> S2 (#6757) added the `registerShareResolver` seam. `features/sharing/sharingService.ts`
> no longer imports app-builder, campaign-ops, chat-export, cms, commerce,
> creative-briefs or documents, so those 7 sites are gone. The `conversation`
> resolver moved verbatim into `features/sharing/coreShareResolvers.ts`, and its
> chat-export import moved with it. That one site is listed at its new path, so
> it is a move, not growth.
>
> **CORRECTED 2026-12-11 (batch `core-shrink-w0`, #6745): 392 sites.** Core-shrink
> S4 (#6745) moved 19 demo seed modules from `host/` into their owning features.
> 49 host sites went with them, among them `host/exampleDataSeeders.ts` ×
> tutorials, which empties the job-search and tutorials groups (both removed). 26
> sites moved with their module and stay. They are now edges between two features,
> such as `features/email/demoContentMarketingSeed.ts` into campaign-brief,
> campaign-orchestration, documents and forms (the residue named in ADR 1031's S4
> addendum). No import was added. The same 49/26 as the closed landing PR #6768,
> recomputed on the batch. The ceiling record says the same.
>
> **CORRECTED 2026-12-17 (#6745 landed on `main`): 354 sites, from 376.** Re-measured
> on `dd861ce217`, where the rest of Waves 0 and 1 had landed first. 48 host sites are
> gone and 26 moved with their module. The 392 above was the batch's own count.

Release notes: P1 changes what a workspace can hide (upgrade note). P4 and P5 add
toggles (MINOR under ADR 0052). No app migration unless P1's count is non-zero.

## Open questions (the user's decisions)

1. **The lock set:** Settings and Menu settings, or also Dashboard and Chat?
2. **Group C stays in core,** with hide plus operator-only as the adopter's tool.
   Agree, or should a phase split service from surface for any of them, cms first?
3. **The adopter menu lives at `src/adopter/menu.ts`** (adopter-owned), not in the
   distribution manifest. Agree?
4. **Moved features stay on by default** in the stock distribution, so no
   existing workspace changes. Or should groups A and B ship default-off in new
   workspaces only?
5. **ADR 0820 §8.5 kept goals, proposals and task-deck in core** (your decision,
   2026-10-05). #5786 asks to make them optional. Keep §8.5, with their entries
   hideable under D1, or move them into group B?

## Decisions (2026-11-12)

The user accepted the recommended answer to each question:

1. **Lock set:** Settings and Menu settings only. Dashboard stays reachable from
   `/` and the logo, and Chat from its deep links, when their entries are hidden.
2. **Group C stays in core.** No service/surface split now; hide plus
   operator-only (track 4) is the adopter's tool. cms has 23 importers outside
   its package (the public site, SEO, docs, migrations).

   > **Correction note (2026-12-10, ADR 1241 U4):** reopened for **entities**
   > and **publishing** only — both get a service/surface split (kernel and
   > shell/document door to `host/`). The cms editor split stays deferred, as
   > decided here. Group C's U2 and U3 changes are recorded at D5.
3. **The adopter menu lives at `src/adopter/menu.ts`**, the ADR 1031 seam, not in
   the generated distribution manifest.
4. **Moved features stay on by default.** No default-off for new workspaces.
5. **goals and task-deck move into group B; proposals stays in core.** Outside
   their packages, task-deck has no importers and goals only event-type and
   discovery registration. ADR 0820 §8.5 carries a correction note.

   > **Correction note (2026-12-10, ADR 1241 U5, U6):** **proposals now leaves
   > core too**, into a new `authoring` bundle with workflow-author (into which
   > ambient-work-graph folds, ADR 0820 §8.4), builder-pair and agent-author.
   > The reason it stayed ("ambient-work-graph imports it") is circular once
   > ambient leaves with workflow-author (U5). Its capability facet is already
   > absent-honest. The stock distribution keeps the `authoring` bundle, so no
   > workspace changes (Decision 4 holds).

## Addendum (2026-12-10) — core-shrink S6: discovery facets are contributed, and a boot check refuses unbacked flags

ADR 1241 Wave 0 item S6 (core review SYNTHESIS D-viii). `routes/discovery.ts` imported
four non-core features and advertised their facets on an env flag alone:
`agents.deployment` (agent-deployments, `OPENWOP_AGENT_DEPLOYMENT=on`),
`agents.proposals` (proposals, `OPENWOP_PROPOSALS_ENABLED=true`), `agents.goals`
(goals, `OPENWOP_GOALS_ENABLED=true`) and `dataResidency` (cdp,
`OPENWOP_DATA_RESIDENCY_ENABLED=true`). A build that left one of those features out with
its flag set would have advertised a capability nothing serves. This is the goals
"discovery registration" edge that answer 5 above names.

- **Seam:** `host/discoveryFacets.ts`. Each feature registers its existing ONE builder
  from `feature.ts` (`registerDiscoveryFacet`); goals' builder moved out of discovery into
  `features/goals/capability.ts` unchanged, and cdp gained `dataResidencyFacet()`.
  Discovery emits a facet only when it is registered AND its builder returns a value.
- **Boot check:** `createApp` calls `assertDiscoveryFacetsBacked()` right after feature
  registration (beside the ADR 0621 session-authority assertion). An env flag that lights a
  facet whose feature is not composed logs `discovery_facet_unbacked` and refuses to boot,
  naming the flag and the feature.
- **No wire change, no RFC.** Every facet keeps its shape, position and gate. The served
  `/.well-known/openwop` of the default distribution is byte-identical, pinned flags-off and
  flags-on by `core-shrink-s6-well-known-snapshot.test.ts` (snapshots cut on `origin/main`
  before the seam). Withholding an unbacked claim only makes the host more honest under the
  RFCs it already implements for these facets (RFC 0082 deployment, RFC 0096 proposals,
  RFC 0097 goals, and the v2 `dataResidency` family), so the
  CLAUDE.md three-part RFC test is not engaged.
- **Witness:** `core-shrink-s6-discovery-facets.test.ts` (unregistered facets never emitted
  even with flags on, builder parity flags on and off, the boot check names each missing
  feature and passes when all are composed, an import guard on `discovery.ts`).
- **Not in scope:** the `connections` OAuth advertisement (connections stays core), and the
  run-create residency admission in `routes/runs.ts` (the data-residency/purpose seam item).

## Addendum (2026-12-11) — core-shrink Wave 1: agent-deployments leaves core for `governance`

ADR 1241 Wave 1 move (SYNTHESIS §5: "agent-deployments → governance ← S6 + env↔registered
boot check, new toggle"; group report B §agent-deployments). Prerequisite S6 is above.

- **Placement.** `agent-deployments` leaves `core` in `distributions/bundles.json` and joins
  the sellable `governance` bundle (beside environments, evals and model-router). It is a
  new toggle id (never in `RETIRED_TOGGLE_IDS`), so no ADR 0820 §8.2 retirement procedure
  applies. D3.1 holds both ways: it has a toggle, and nothing on the boot graph imports it
  (the only importer is the registry; discovery reads it through S6), so the D4 import-closure
  allowlist gains no site.
- **Toggle.** `agent-deployments`, category Governance, default **ON**, `bucketUnit: tenant`.
  The stock distribution keeps it, so no workspace changes (D3.4, Q4). Seed coverage
  acknowledges it as demo-data-free (a seeded release history would be fabricated).
- **Two switches, two scopes (decision).** `OPENWOP_AGENT_DEPLOYMENT=on` stays the HOST
  advertisement switch, read through the S6 seam. The toggle is the WORKSPACE switch. Off for
  a workspace, the feature behaves there as a build without it: every route 404s
  (`requireFeatureEnabled` after the advertisement check, so an unadvertised host answers
  exactly as before), a channel-bound node fails closed with `channel_not_advertised`, and an
  unpinned agent runs its head. A toggle-store or entitlement fault fails closed on both
  executor lanes (the serving lane returns `null`, never the head). Recorded pins are still
  re-read on replay and fork. The data hooks (archive retention pins, deleted-agent cleanup,
  draft minting) stay unconditional, so a flip never prunes a version a row names or strands
  a deleted agent's rows. This is the cdp `dataResidency` precedent: a host-wide facet with a
  per-workspace toggle.
- **Mover rules (D3.5).** The routes are tenant-scoped (no `:orgId`), so `authorizeOrgScope`
  does not apply; every route enters through `gateEnabled` (advertisement, then toggle and
  plan). The executor lanes resolve through `resolveOne`. **§6 deploy order:** if production
  narrows `OPENWOP_BILLING_PLAN_FEATURES` and prices `governance`, `free` must list
  `agent-deployments` before this build ships, or free workspaces (and a conformance tenant
  that is not plan-exempt) get the plan 403 on the deployments routes and their agents fall
  back to the head. With the plan unnarrowed (the default) the paywall is a no-op.
- **Boot check (env↔registered).** S6 already refuses `OPENWOP_AGENT_DEPLOYMENT=on` without
  the feature. The second flag that names this feature, `OPENWOP_AGENT_VERSIONS=on`, was
  silently inert without it (no serving resolver, so unpinned agents ran the head while the
  operator believed they ran `stable`). `createApp` now calls `assertAgentServingBacked()`
  beside the S6 check and refuses to boot, naming the flag and the feature.
- **No wire change, no RFC.** The facet, its shape and its env gate are unchanged.

## Addendum (2026-12-11) — core-shrink Wave 1: goals leaves core for the `agents` bundle

ADR 1241 P5 Wave 1, the move SYNTHESIS.md §5 lists as `goals → agents ← S6, G3`. It
implements decision 5 above (goals into group B). Core shrinks by one.

- **Catalog.** `distributions/bundles.json` drops `goals` from `core` and adds it to the
  `agents` bundle. `scripts/distribution-import-closure.allowlist.json` drops `goals`
  from `auditCore`: no module outside the package imports it (S6 removed the last edge,
  `routes/discovery.ts`), so no site is added or removed and the ceiling stays 415.
- **A toggle, because the bundle is sellable.** U1 lets a feature leave core without a
  toggle only for build-only exclusion. `agents` is sold, so ADR 0820 §1
  (bundle ids are toggle ids) applies, and the always-on ⊆ core check in
  `gen-distribution` still holds until G2 lands. `goals` gets `toggleDefault`
  `{ id: 'goals', status: 'on', bucketUnit: 'tenant', category: 'Agents' }`. The id was
  never in `RETIRED_TOGGLE_IDS`, so no stored override is wiped (ADR 0820 §8.2 does not
  apply). Default ON keeps every workspace as it was (decision 4, D3.4).
- **Mover rules (D3.5).**
  - `authorizeOrgScope`: not applicable. The goals routes never used
    `requireOrgScope`; they ask a tenant scope (ADR 0908 D1).
  - Routes: `requireGoalsScope`, which every route calls first, now calls
    `requireFeatureEnabled('goals')` before the scope check (404 when off, the ADR 0419
    plan check when sellable).
  - Chat tool `openwop:goals.list`: `resolveFeatureAccess('goals')`, a typed
    `feature_disabled` / `not_entitled` refusal.
  - `ctx.features.goals`: the surface seam already gates a surface whose id is a
    toggle id, so registering the toggle is enough. The `feature-surface-toggle-ratchet`
    always-on exemption for goals is removed.
  - Daemon lane: the continuation job is stamped `featureId: 'goals'` (ADR 0820 §7 G6),
    so the schedule daemon resolves toggle and plan at each fire and auto-pauses on a
    lapse. The `adr0820-feature-job-featureid-ratchet` exemption for goals is removed. A
    job armed before the stamp carries no `featureId`; the goals fire gate asks the same
    question for such a job only (`feature-disabled` / `plan-lapsed`).
  - **§6 deploy order: a prerequisite, not done here.** MEASURED 2026-12-11 with
    `scripts/check-billing-config.mjs --cloud-run openwop-app-backend` against this
    branch's catalog: production narrows `free`, prices `agents`, and `free` does not
    list `goals` (only `scheduled-agent-chats` from `agents`). Shipping this build first
    would refuse goals to every free-plan workspace (`not_entitled`) that is not on the
    superadmin list. So, before the build that carries this change deploys, the
    operator adds `goals` to `OPENWOP_BILLING_PLAN_FEATURES.free` (§6 step 1), and
    re-runs the checker. The same holds for any white-label that narrows `free`.
- **Discovery.** Unchanged: goals already contributes `agents.goals` through the S6
  facet seam, and the boot check refuses `OPENWOP_GOALS_ENABLED=true` in a build without
  goals.
- **KickTodo.** The manifest the ADR 1031 closure reads is KickTodo's own
  `distributions/kicktodo.json`, which moved downstream in ADR 1031 P3, so nothing in
  this repo is edited for it. MEASURED on `kicktodo/kicktodo` `origin/main`: it already
  selects the `agents` bundle, and `kicktodo-core` and `kicktodo-metrics` declare
  `dependsOn: ['goals']`. Once KickTodo syncs this `bundles.json`, goals arrives through
  `agents` and the closure holds with no manifest edit. Its manifest description's
  phrase "goals … ride core" goes stale; that is a downstream text fix.
- **`no-sales`** (core + commerce + crm) now excludes goals. Its eraser and exporter are
  registered from the package, which no host module reaches, so G3's
  `subject-eraser-build-exclusions` reports them excluded, not failed.
- **Not in scope:** a lapsed-plan feature export (`GET …/export/features/goals`,
  ADR 0820 §7). The DSAR exporter still covers a person's goals.
- **Witness:** `backend/typescript/test/core-shrink-w1-goals-toggle.test.ts` (default ON
  serves every lane and stamps the job; OFF for one workspace gives 404 on every route,
  `feature_disabled` from the tool, `host_capability_disabled` from the surface, and a
  `feature-disabled` skip for stamped and unstamped jobs, while another workspace keeps
  serving).

## Addendum (2026-12-16) — core-shrink Wave 1: two group A features leave core

ADR 1241 P5 Wave 1 (the record is in ADR 1241's implementation note of the same
date). Both are D5 group A ("toggle, gate the mount, `featureId` on its nav").

- **manual-tests → standalone (steward-only).** New toggle `manual-tests`,
  default ON (D3.1, D3.4). Its routes resolve it first (D3.5). The page shows
  its not-enabled state unless both it and `developer-tools` are on (D3.3). It
  is never sold, so no plan step applies.
- **structured-handoffs → `agents`.** Toggle `structured-handoffs` restored,
  default ON (D3.1, D3.4). The id is not in `RETIRED_TOGGLE_IDS`. Its routes and
  both observers resolve it (D3.2, D3.5). The core review-card control
  (`chat/reviews/ReviewHandoff`) is gated on it (D3.3). `agents` is priced in
  production, so the D3.5 §6 deploy order applies: prod
  `PLAN_FEATURES.free` must list `structured-handoffs` before the build ships.

## Addendum (2026-12-16) — core-shrink W1b: the operator consoles leave core for `operator-console`

ADR 1241 Wave 1 (W1b) moves three D5 **group A** features — `heartbeat-admin`,
`managed-tier-admin` and `runtime-posture` — out of `core` into a new grouping,
**`operator-console`**, which is `sellable: false` (ADR 1241 U7). It is a build-scope
grouping only: never priced, never paywalled, never a store card, and
`check-billing-config` refuses any price, plan or trial that names it, so no
`PLAN_FEATURES.free` change is needed (the §6 deploy order does not apply).

- **D3.1.** Each gains a toggle with its own id (none was ever in `RETIRED_TOGGLE_IDS`),
  category Admin, default **ON**, `bucketUnit: tenant`. D3.4 holds: the stock
  distribution keeps all three, unchanged.
- **D3.2/D3.3.** Every route runs `requireSuperadmin` and then `requireFeatureEnabled`,
  so the operator gate is untouched and an operator gets 404 while a toggle is off.
  The nav entries moved from `chrome/features.tsx` to one `FrontendFeature` per id,
  `superadminOnly: true` plus `featureId: <id>`.
- **The toggle gates the console, not the seam.** The heartbeat and free-tier config
  providers stay registered whatever the toggle says, so a toggle flip never changes
  the loop or the free tier. Only an EXCLUDED build drops the providers (the env
  defaults then apply); ADR 1241's W1b note records that as a D7 caveat.
- **D3.5.** Superadmin-only, host-global routes with no `:orgId`: no `authorizeOrgScope`
  change; no tools, surfaces or daemons to route through `resolveOne`.

Details and proof: ADR 1241 § "Implementation note — P5 Wave 1 (W1b)" and
`backend/typescript/test/core-shrink-w1-operator-consoles.test.ts`.

## Addendum (2026-12-17) — core-shrink W2d2: billing and portability leave core for `monetization`

**Decision note (2026-12-17, user decision U3 accepted 2026-12-10, implemented
now).** This overrides the group C bullet "billing … stays in core as a package"
(D5 above), as the 2026-12-10 correction note there announced. ADR 1241 Wave 2
(W2d2) moves `billing` (group C) and `portability` (group B) out of `core` into a
new grouping, **`monetization`**, which is `sellable: false` (ADR 1241 U7): never
priced, never paywalled, never a store card, and `check-billing-config` refuses any
price, plan or trial that names it. So no `PLAN_FEATURES.free` change is needed.

- **D3.1, amended by U1.** `billing` keeps its toggle and its default (**OFF**, as
  today); D3.4 holds because the stock distribution composes the grouping and no
  workspace changes. `portability` stays toggle-less: it serves the RFC 0098
  export/import seam, which a per-tenant switch must not hide. It leaves core for
  build-only exclusion, which U1 allows once D4 closure (no edges into it) and the
  distribution-aware eraser set (`subjectEraserExclusions.ts`) hold.
- **D3.2.** With billing absent, every reader degrades the way billing OFF already
  does: the entitlement, plan-limit and prepaid-balance seams are empty, so nothing is
  paywalled, no plan cap applies and the balance reads 0; the SPA reads the
  entitlements 404 as `'*'`.
- **Not a clean leaf yet.** commerce and commerce-connect still import billing's
  secret ref and hooks (declared edges now), and their Stripe events arrive on billing's one webhook, so a
  build that ships them must select `monetization` (`no-sales` now does;
  both declare `buildRequires: ['billing']`, so `gen-distribution` refuses a
  manifest that does not, and a priced host refuses to boot without billing). The
  marketplace shop still imports billing's client until its split lands.

Details and proof: ADR 1241 § "Implementation note — P5 Wave 2 (W2d2)" and
`backend/typescript/test/core-shrink-w2-w2d2.test.ts`.

## Addendum (2026-12-17) — core-shrink W2c: team-intent-ledger and the entities product leave core

ADR 1241 Wave 2 (W2c) moves one **group B** feature and the product half of one
**group C** feature (ADR 1241 U4) out of `core`, into **sellable** bundles:

- **team-intent-ledger → `leadership`.** Group B's "dependents first", done in the
  same PR: the project Ledger tab, "Record as decision" and the channel ledger panel
  reach core only through registry slots (`projectTabs`, `chatDecisionRecorders`,
  `channelMemberPanels`); campaign-ops reads decisions through a host seam.
  **D3.1:** a new toggle `team-intent-ledger` (never retired), default **ON** (D3.4).
  **D3.2/D3.5:** routes 404 while off, both chat tools return `feature_disabled`, the
  run-start stamp, the project-chat context and the suggester's enqueue resolve it.
- **entities (product) → `content`.** Group C no longer holds it (correction note
  above). The toggle is unchanged (default OFF).
- **Billing.** Both bundles are priced or plan-listed: production's narrowed `free`
  plan must gain `team-intent-ledger` and `entities` before this build deploys.

Details and proof: ADR 1241 § "Implementation note — P5 Wave 2 (W2c)" and
`backend/typescript/test/core-shrink-w2-w2c.test.ts`.

## Addendum (2026-12-17) — core-shrink W2: prompts, profile-memory and memory-auto-extract leave core for `chat-extras`

ADR 1241 Wave 2 implements **U2** (the group C correction above): **memory-auto-extract**
leaves core **together with profile-memory** (group B), and **prompts** (an ADR 0134
graduate) goes with them. All three land in `chat-extras`, which is `sellable: false`
(ADR 1241 U7), so no `PLAN_FEATURES.free` change is needed and the §6 deploy order does
not apply.

- **D3.1.** All three ids were in `RETIRED_TOGGLE_IDS` and come off it (ADR 0820 §8.2);
  each gets a default-**ON** tenant toggle, category Chat. D3.4 holds: the stock
  distribution keeps all three, unchanged (nobody extracts without their own grant, so
  memory-auto-extract ON changes nothing either).
- **The U2 coupling, made explicit.** memory-auto-extract declares
  `dependsOn: ['profile-memory']` (Personal Memory cannot be switched off while
  extraction is on), and its close observer runs only while **both** toggles are on: with
  the Memory tab hidden, extraction would write facts the person can neither see, delete
  nor switch off. Both share the grouping, so no distribution can ship one without the
  other.

  > **CORRECTED 2026-12-17 (merge chain T16, release manager's decision): `buildRequires`,
  > not `dependsOn`.** The runtime lock above made Personal Memory impossible to switch
  > off while extraction (default ON) was on, the side effect W2d1 rejected for consent,
  > and it failed the ADR 0439 parity test (a declared dependency with no import).
  > memory-auto-extract declares `buildRequires: ['profile-memory']` instead: build
  > scope only, no disable-lock. The runtime guard is the close observer's own check of
  > both toggles. And since the user's decision of the same day, Personal Memory OFF
  > also stops agent recall of and writes to the person's memory (ADR 1241 w2a2 note).
- **D3.2/D3.3/D3.5.** Every route asks its toggle first (404 while off): prompts through
  `authorizeOrgScope`, the two memory features through their toggles. Two exceptions,
  by the release manager's call: **deleting and withdrawing are never refused** (the
  profile-memory DELETE routes and the extraction opt-out), and the extraction grant
  routes check the person's HOME workspace, where the grant and the lane are. The
  `ctx.features.prompts` surface, the `prompt` share links and the RFC 0098
  `prompt-template` portability kind follow the prompts toggle; the observer skips with
  `feature-off`. The frontend reaches the three only through registry slots: the
  `/prompts` nav entry (`featureId`), the chat's `/p-` commands (`chatMounts`) and the two
  My Profile tabs (`profileTabs`).
- **D7.** The DSAR erasers and exporters stay registered whatever the toggles say.

Details and proof: ADR 1241 § "Implementation note — P5 Wave 2 (w2a2)",
`backend/typescript/test/core-shrink-w2-prompts.test.ts` and
`backend/typescript/test/core-shrink-w2-memory.test.ts`.
