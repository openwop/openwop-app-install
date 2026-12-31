# ADR 1236 — Adopter shell seams: the operator tier, the residual asks, and one delivery order for ADRs 1106 and 1107

Status: Accepted (2026-12-08). Pre-implementation `/architect` review, Track A. Built so
far: the event-binding write gate from PR 2 (#6685), which the review found as a real
viewer-write gap and shipped first as its own security fix. PR 1 (1106 P2, the adopter
menu layer) is built; see "PR 1 as built" after the §4 table. Nothing else is built yet.

Requested in openwop/openwop-app#5786 (menu and core) and #5788 (shell tokens and seams),
both raised by the CasaVoga white-label adopter on 2026-11-11. Builds on ADR 0139
(configurable navigation), ADR 0171 (token theming), ADR 0820 §6/§8 (core reclassification),
ADR 0910 (`kicktodo-operator` activation), ADR 1031 (the adopter feature seam), **ADR 1106**
(adopter navigation and an optional core) and **ADR 1107** (adopter shell seams).

## Why this ADR exists, and what it does NOT do

Both issues were already decided. **ADR 1106** (tracks 2 and 3 of #5786) and **ADR 1107**
(#5788 §1–§3) were written in #5792 and **Accepted on 2026-11-12** with the user's answers
to all nine open questions. The reservation for this number was taken without that being
known. Re-deciding the same asks here would create two owners for one decision, which is
the same failure as two services for one concept, one level up.

So this ADR does three things only:

1. **Audits** what landed after 1106/1107 were accepted, what is still unbuilt, and where
   the tree has moved under them (§1).
2. **Decides what 1106 left open:** #5786 track 4, the operator tier ("gets its own ADR",
   1106 header), plus the residual asks neither ADR covered (§2).
3. **Sets one dependency-ordered PR plan** across 1106 P2–P5, 1107 P1–P4 and this ADR's
   own phases, with core-shrinking last (§4).

Every decision in 1106 D1–D5 and 1107 D1–D4, with their recorded answers, stands as
written. Where this ADR refines one (§2 N4), it says so and why.

## 1. Pre-existing-surface audit (MEASURED at `85adbdf78`)

### 1.1 Landed since the issues were filed

| Ask | State | Evidence |
|---|---|---|
| #5786 §2: every nav entry hideable | **Landed** (1106 P1, #5903) | `frontend/react/src/chrome/navConfig/resolveNav.ts:125` (`if (ov.hidden && !f.nav.lockVisible) continue;`); lock set = `chrome/features.tsx:225` (Settings) and `features/navigation-settings/routes.tsx:18` (Menu settings); `featureTypes.ts:103-106` |
| 1106 P1 migration | **Not needed** (0 stored rows in production) | 1106 "P1 MEASURED 2026-11-14" note |
| #5786 §5: same icon twice in one group | **Landed** (#5791) | `chrome/__tests__/navGroupHygiene.test.ts:17` (distinct icons per group) |
| #5786 §5: Workspace group order, Settings mid-list | **Landed** (#5791) | `navGroupHygiene.test.ts:35`; Settings `order: 100` at `chrome/features.tsx:225` |
| #5786 comment: Chat widgets as a top-level entry | **Already handled** | `features/chat-widget/routes.tsx` `hiddenWhenFeature: 'chat-deployment'` plus `hubTab`; same for Scheduled chats (`features/scheduled-chats/routes.tsx:28`) |
| #5788 §4: Needs-you shows run ids | **Landed** (#5791) | `features/dashboard/sharedReads.ts` (the owned workflow's name, then the built-in name, then the id) |
| #5788 §4: "Hello, Owner." | **Withdrawn** by the reporter (CasaVoga's own page) | #5788 comment 1 |
| #5788 §3: adopter sets the home route | **Partly landed, by a different route than 1107 chose**: `VITE_BRAND_APP_HOME_PATH` (2026-11-21, `8afc8e98c`, for DeckTalk) | `brand/defaults.ts:77-80,103-108`; `features/dashboard/routes.tsx:33-52` (`RootRedirect` → `AppHomeRedirect`). See N4 |
| Operator surfaces marked `superadminOnly` | **Partly**: 9 entries | `chrome/features.tsx:215` (Ops), `:309` (Feature toggles), `:314` (Agent allowlists), `:329` (Audit log), `:343` (Heartbeat), `:348` (Free tier), `:354` (Runtime posture), `:361` (Data health), `:367` (Data catalog) |

### 1.2 Still unbuilt

| Decision | Evidence it is absent |
|---|---|
| 1106 D2 adopter menu layer (`src/adopter/menu.ts`, `adopter ← tenant ← user`) | `resolveNav.ts:37-44` takes only `tenant` and `user`; `types.ts:57-60` `MenuConfigBundle` has two layers; no `src/adopter/` in this repo (expected) and no glob for `adopter/menu` |
| 1106 D2 `HeaderDef.labelKey`, adopter-only `ItemOverride.label/labelKey/hint/hintKey` | `chrome/navConfig/types.ts:19-48` |
| 1106 D4 import-closure check | `scripts/gen-distribution.mjs` has only `alwaysOnFeatureIds` (`:244-259`) and the core rule (`:314-316`); no import scan |
| 1106 D5 groups A and B | `distributions/bundles.json` `core` still lists all of them |
| 1107 D1 shell org (`OrgSelectionProvider`, `useShellOrg`) | `ui/useOrgSelection.ts:84-93`: per-page `useState(initialOrgId)`; no provider anywhere |
| 1107 D2 adopter home (`src/adopter/home.ts`: `element`, `tiles`) | `features/dashboard/routes.tsx:61` renders `<DashboardPage />` unconditionally; `allTiles.ts:880` `defaultLayoutFrom` has no adopter input |
| 1107 D3 adopter wording overrides | `i18n/resources.ts:100-106,143-144`: only whole new namespaces, duplicates throw; no override merge |
| 1107 D4 tokens and `appFooterText` | No `--page-title-font`, `--label-font`, `--label-case`, `--chip-radius`, `--focus-ring*`, `--control-height`, `--app-*` in `src/styles/`; `.page-header__title` hard-codes `var(--sans)`/`--weight-marquee` (`styles/global.css:6080-6084`); `.app-footer` hard-codes mono 10.5px (`global.css:1231-1237`); `App.tsx:616` prints `brand.footerText`; backend `features/brand/types.ts:185`, `brandService.ts:381` know only `footerText` |
| 1107 D4 one status primitive | `StatusBadge` still in 39 production `.tsx` files |
| #5786 "optional `labelKey` on registry nav groups" | `features/registry.ts:200`: `navGroups?: readonly { label: string; after: string }[]`, literal only. **Not covered by 1106** (its `labelKey` is on `HeaderDef`, the menu-config layer, a different object) |
| #5786 §5 single-item groups | No rule; `navGroupHygiene.test.ts` does not cover it |

### 1.3 Contradictions and drift against the issues and against 1106/1107

1. **`core` is 56, not 55.** `data-health` joined after 1106's audit. It is a
   superadmin-only operator surface (`chrome/features.tsx:361`), so it belongs in 1106
   group A.
2. **The home has two mechanisms now.** 1107 D2 (amended) rejected moving the landing
   path, then `VITE_BRAND_APP_HOME_PATH` shipped that path option nine days later for
   another adopter. CasaVoga still swaps the dashboard element through an integration
   edit to upstream `features/dashboard/routes.tsx` (its lines 28-29), which is the
   element seam 1107 D2 specifies. Both are needed; N4 sets their precedence.
3. **"Operator" is already a word in this host.** ADR 0910's `kicktodo-operator` is a
   just-in-time, audited activation of a superadmin inside a system-owned workspace
   (`host/operatorAccess.ts:1-10`). A new `operator` nav tier would give one word two
   authorities.
4. **The server never resolves the menu.** No `resolveNav`, `superadminOnly` or
   `lockVisible` exists under `backend/` (grep, 0 hits). The menu-config routes only
   store and return the two layers (`features/navigation-settings/routes.ts:39-78`), and
   resolution is client-side (`NavConfigProvider.tsx:134-152`). So "enforce the operator
   tier in server-side nav resolution" has no site. The enforcement point is each
   surface's own route gate (O3).
5. **Much of the issue's operator list is the firm's own configuration, not the
   deployment's.** Examples: the model router authorizes on tenant scope
   (`backend/typescript/src/features/model-router/routes.ts:34-48`); environments write on
   `host:members:manage` (`features/environments/routes.ts:46,110`); manual-test results
   are per-subject by design (`features/manual-tests/routes.ts:7-13`). Hiding these from a
   firm's admin is a product decision for one adopter, not an upstream authorization
   fact (O2).
6. **CasaVoga's OPERATOR list is wider than the issue's.** Its
   `frontend/react/src/adopter/navDefaults.ts` OPERATOR set adds `/prompts`, `/memory`,
   `/appearance`, `/domains`, `/cms`, `/publishing`, `/commerce-connect`, `/usage` and
   others. This confirms that the set is per adopter.
7. **Unverified authorization gap (adjacent, not caused by this work).** The host-event
   binding writes (`backend/typescript/src/routes/hostEvents.ts:76` POST, `:117` PATCH,
   `:135` DELETE) carry no role check in the handler, and no route test asserts that a
   plain member is refused. The page is `tier: 'admin'` (`chrome/features.tsx:336`). A
   binding starts a workflow on a host event. This review did not prove a member can
   write, because a path-level gate may exist that a handler read cannot see. PR 2 makes
   the call with a route test (O4).

## 2. Decisions

### O1 — The operator tier is `nav.superadminOnly`. No new `FeatureTier`.

The deployment's operator is exactly the env-bound superadmin: a caller whose active or
personal tenant is in `OPENWOP_SUPERADMIN_TENANTS`, or the wildcard key
(`host/superadmin.ts:6-12`). The authority already exists, already has a nav projection
(`authorityAllows`, `resolveNav.ts:53-59`), and is already the server gate for every
host-global admin surface (`requireSuperadmin`). A customer firm's principal is a tenant
owner or admin (`client/useEffectiveAccess.ts:88-100`).

A new `tier: 'operator'` was rejected for three reasons:
- `tier` selects the route shell and archetype as well as a gate
  (`resolveNav.ts:112-114`), so a third value touches every shell consumer.
- `operator` collides with ADR 0910's activation (§1.3 item 3).
- It would add a second name for the authority `superadmin` already names.

### O2 — Two classes of admin surface, two different levers

**Class H: host-global.** The surface's mutating routes are `requireSuperadmin` on the
server (Heartbeat, Free tier, Runtime posture, Feature toggles, Agent allowlists, Audit
log, Ops, Data health, Data catalog). **Upstream marks every Class H entry
`superadminOnly: true`, and a parity ratchet holds it there** (O3). A firm admin seeing a
page whose every write answers 403 is an honest server and a dishonest menu.

**Class T: tenant-scoped.** The surface configures the firm's own workspace: Models,
Environments, Event bindings, Capabilities, CLI, Example data, Prompts, Memory, UI
plugins, Menu settings, Design system, Manual tests, Appearance. **Upstream does not mark
these.** Doing so would remove each one from every firm admin on every install, including
single-tenant installs whose owner is not a listed superadmin. Two levers serve an adopter
who wants them gone:

- **Presentation:** the 1106 D2 adopter layer's `ItemOverride` gains
  `superadminOnly?: true`, with three constraints:
  - It is **honoured only from the adopter layer.**
  - It is **narrowing only:** it can add the restriction but never lift a declared one.
  - It is **applied before `authorityAllows`.** Every consumer then inherits it: Sidebar,
    AdminLayout, `AdminOverviewPage.tsx:28`, `CommandPalette.tsx:120` (all through
    `useResolvedNav`), and `MenuSettingsPage.tsx:103-106`, which reads `FEATURES`
    directly and must take the same adopter-merged list.

  This replaces CasaVoga's OPERATOR list, the part 1106 D2 left to this ADR.
- **Enforcement:** an adopter that wants a Class T surface unreachable for firms turns its
  toggle off for those tenants. The `requireFeatureEnabled` gate then refuses the routes
  server-side. A surface with no toggle needs one first, which is 1106 D3 (PRs 10+).
  Presentation and enforcement stay separate levers on purpose. Hiding never claims to
  secure anything (1106 D1).

The firm-side "one short admin group" the issue asks for is an adopter-layer regrouping
(headers plus `group`). It needs no upstream default change.

### O3 — Where the operator tier is enforced, and how it is witnessed

The server does not resolve the menu (§1.3 item 4), so nothing in the server's nav path
can be gated. Enforcement and its tests sit at three points:

1. **Class H parity ratchet** (frontend, `chrome/__tests__/`). It is a table of each
   `superadminOnly` entry → the backend route module and gate it projects. It fails when
   an entry gains or loses `superadminOnly` without a row. Backed by **one backend route
   test per Class H surface not already witnessed**: a non-superadmin tenant admin's
   cookie session gets 403 on a mutating route, and `Bearer dev-token` gets 2xx. The
   dead-letters test (`test/adr0988-host-event-append-failure.test.ts:163-175`) is the
   existing pattern.
2. **Stored layers cannot carry the restriction.** `validateMenuConfig` is already
   closed-world: it copies only `tier`, `group`, `order` and `hidden`
   (`features/navigation-settings/service.ts:113-122`), so a workspace or personal layer
   cannot store `superadminOnly` or a label. A route test pins it: a PUT to `/tenant`
   (superadmin) and to `/me` carrying `superadminOnly` and `label` reads back without
   them. The adopter layer is build-time code, never a stored row.
3. **The menu-config tenant write stays superadmin-only** (`routes.ts:59-61`). That is
   unchanged and out of this ADR's scope; see Q3.

### O4 — The host-event binding gate is settled by a test before any nav change touches it

PR 2 adds the missing route test: a plain member's POST to `/host/openwop-app/host-events`.
- **If it is refused**, the test is the witness and nothing else changes.
- **If it succeeds**, that is a security defect independent of this ADR. It gets its own
  PR with a `workspace:write` or admin gate through the shared tenant-scope helper and a
  sabotage-witnessed route test. It is reported, not folded into a menu PR.

### N1 — Registry nav groups get an optional `labelKey`

`FrontendFeature.navGroups` (`features/registry.ts:200`) becomes
`{ label: string; labelKey?: string; after: string }`:
- `labelKey` resolves in the feature's own namespace, the same rule as its nav entries;
- the literal `label` remains the id and the English fallback.

This is what CasaVoga's adopter-declared groups (Pipeline, Design, Firm) need to
translate. It is distinct from 1106 D2's `HeaderDef.labelKey` and does not replace it.

### N2 — Single-item groups keep their header upstream

The stock menu is not auto-folded. Folding would move an entry under its neighbour's
heading only when other entries happen to be toggled off. The same item would then change
group from one workspace to the next, and the collapse cookie, keyed by group, would
attach to a different set. An adopter regroups with the D2 layer, which is the tool for
exactly this. The hygiene test gains a **report** (not a failure) listing stock groups
with one declared entry, so a new one is a visible choice.

### N3 — The three operator entries stop sharing `ActivityIcon`

Ops (`chrome/features.tsx:215`), Heartbeat (`:343`) and Runtime posture (`:354`) share an
icon across groups, which the #5791 rule allows. An adopter that collapses operator
entries into one group (O2) puts them side by side, so Heartbeat and Runtime posture get
distinct icons in PR 2. Same rule, applied after the regroup.

### N4 — Home: two seams with a stated precedence (refines 1107 D2)

- **`VITE_BRAND_APP_HOME_PATH`** (landed) decides **where** `/` and "Open app" land. It
  is build-time and checked against the manifest and the caller's toggles
  (`chrome/appHome.ts`).
- **`ADOPTER_HOME.element`** (1107 D2, unbuilt) decides **what `/dashboard` renders**.
  CasaVoga needs it today to retire an integration edit.
- **`ADOPTER_HOME.tiles`** (1107 D2) is unchanged.
- **Refinement:** the sidebar logo (`chrome/Sidebar.tsx:164`, hard-coded `/dashboard`)
  follows the resolved app home when `VITE_BRAND_APP_HOME_PATH` is set. 1107 D2 said the
  logo is unchanged. That stays true in the default and element-swap cases, which are
  all 1107 knew. With a configured path, a logo that lands somewhere other than the home
  breaks the "logo = home" convention the shell otherwise keeps. Unset, the default build
  is byte-identical.

### N5 — `data-health` joins 1106 group A

It is superadmin-only in the menu and newer than 1106's audit. It follows group A's
rules: a toggle with `toggleDefault` on, and a gate on any daemon.

## 3. Alternatives weighed

| Option | Cost now | Debt / forecloses | Verdict |
|---|---|---|---|
| A new ADR re-deciding #5786/#5788 from scratch | One document | A second owner for nine decided questions; the two would drift | Rejected (see top) |
| `tier: 'operator'` | Every shell and archetype consumer | A word collision with ADR 0910; a third tier for an authority that already has a name | Rejected (O1) |
| Upstream marks the whole issue list `superadminOnly` | One PR | Strips firm admins of their own tenant config on every install, single-tenant ones included | Rejected (O2 Class T) |
| Adopter-layer `superadminOnly`, Class H parity upstream, toggles for enforcement | Two small PRs | None new; reuses `authorityAllows`, the D2 layer and `requireFeatureEnabled` | **Chosen** |
| Keep CasaVoga's `adoptNav` function | None upstream | A function over `FEATURES` can widen tier or authority by accident (1106 Alternatives) | Rejected |
| Auto-fold single-item groups | Small | Entries change group by toggle state; the collapse cookie misattaches | Rejected (N2) |
| Drop 1107 D2's element now that a home path exists | Less code | CasaVoga keeps patching an upstream file | Rejected (N4) |

## 4. Delivery plan: small PRs, dependency order

Each PR is independently gateable and ships nothing that changes a stock install's
behaviour unless its row says so. Frontend gate: `( cd frontend/react && npm run build )`
plus vitest. Backend: vitest, with route tests (`createApp` + `listen` + cookie jar) where
a row says so.

| # | ADR · phase | Scope | Depends on | Tests / witnesses |
|---|---|---|---|---|
| 1 | 1106 P2 | The adopter menu layer: a `resolveNav` third layer (`adopter ← tenant ← user`); a glob loader for `src/adopter/menu.ts` (absent → `EMPTY_MENU_CONFIG`); adopter-only `ItemOverride.label/labelKey/hint/hintKey`; `HeaderDef.labelKey` (`adopter-menu` ns); "Reset menu" resets to the adopter layer; `MenuSettingsPage` reads the merged list. A cross-reference line in 1106/1107 pointing here | — | Resolver: three-layer precedence; adopter rename ignored from tenant/user; an absent file equals today's output (existing parity test). A fixture adopter menu proves the glob in a build (1031 P1 pattern). Sabotage: drop the layer, and the precedence case reds |
| 2 | **1236 O2/O3/O4, N3** | Adopter-layer `superadminOnly` (narrowing, adopter-only, before `authorityAllows`); the Class H parity ratchet and the missing Class H route tests; the host-event binding member-write test; distinct Heartbeat/Runtime-posture icons | 1 | Frontend: a fixture adopter entry is hidden for a tenant admin and shown for a superadmin in Sidebar, AdminOverview, CommandPalette and MenuSettings; a tenant/user layer cannot lift it. Backend route tests: tenant admin 403 / `dev-token` 2xx per Class H surface not yet witnessed; menu-config PUT `/tenant` and `/me` drop `superadminOnly` and `label`. Event bindings: member POST asserted (O4 decides what follows). Sabotage: remove one entry's `superadminOnly`, and the parity ratchet reds |
| 3 | 1236 N1, N2 | `navGroups[].labelKey`; the single-item-group report | — (any time) | A registry test: `labelKey` resolves through `navLabel` in the feature namespace, and the literal is used without it; `check-i18n` sees the key |
| 4 | 1107 P1a | App-scoped `--app-*` aliases; `--page-title-font/weight`, `--label-font/case`, `--chip-radius`, `--focus-ring-color/width/offset`, `--control-height`, each defaulting to today's computed value; rules re-pointed at them; DESIGN.md | — | `check-css-tokens` resolves every new token; a computed-style test shows stock values unchanged; a brand fixture setting `--app-text-body` leaves an `.fp-*` size unchanged. The ~114 `:focus-visible` rules in `global.css` move in this PR only where they already share one value; outliers stay and are listed |
| 5 | 1107 P1b | `appFooterText` (backend `brand/types.ts` and `brandService.ts` validation, AppearancePanel field, `App.tsx:616`); `--app-footer-font/case`; `StatusBadge` → `.chip` no-growth ratchet; the sidebar-foot overlap checked in a browser at a large type scale | 4 | Backend brand route test: `appFooterText` round-trips, is capped like `footerText`, and an empty string is kept. Frontend: footer reads `appFooterText` and falls back to nothing; the ratchet count is pinned at 39. Browser screenshots light and dark |
| 6 | 1107 P2 | `OrgSelectionProvider` in the shell and `useShellOrg()`; `useOrgSelection` seeds from it | — | 1107 P2's hook tests, plus a route test that a stored id for an unreadable org changes nothing server-side |
| 7 | 1107 P3 + N4 | `src/adopter/home.ts` (`element`, `tiles`); the logo follows the configured home | — | 1107 P3's tests, plus: with `VITE_BRAND_APP_HOME_PATH` unset, the logo stays `/dashboard` (byte-identical); set, the logo goes to the resolved home |
| 8 | 1107 P4 | Adopter wording overrides (`auth` and `consent` excluded) | — | 1107 P4's build fixtures (missing key, placeholder mismatch, `auth` override, each fails) |
| 9 | 1106 P3 | The D4 import-closure check in `gen-distribution.mjs` | — | Script test: a core module importing an excluded package fails; a listed guarded site passes; today's tree lists the known edges |
| 10+ | 1106 P4 then P5 | **Core-shrinking, last.** Group A (plus `data-health`, N5), two or three features per PR; then group B one dependent seam at a time, then the move | 9 | Per feature: toggle on/off; off removes its nav and its routes answer through `requireFeatureEnabled`; its daemon does not start; an excluding distribution passes `check-whitelabel-build.sh`. Per group-B seam: a route test with the feature off showing the dependent degrade (empty, not 500) |

> **PR 5 as built (2026-12-29).** `appFooterText` is on the runtime brand, the Appearance
> screen and `VITE_BRAND_APP_FOOTER_TEXT`; `chrome/AppFooter.tsx` draws it. As the row says,
> it falls back to nothing, so an install that set `footerText` loses that line inside the
> signed-in app until it sets the new one. `--app-footer-font/-case` follow the PR 4 pattern.
> The `StatusBadge` ratchet is in `ui/__tests__/inlineCreateFormRatchet.test.ts`. The
> sidebar foot was looked at in a browser, light and dark, in a 460px-high window with the
> app's text tokens raised to 17-22px: no overlap, the menu scrolls and ends where the foot
> begins.

> **PR 7 as built (2026-12-29).** `features/dashboard/adopterHome.ts`; see the correction
> at ADR 1107 D2. PRs 3, 4, 6, 8 and 9 have also merged.

> **PR 1 as built (2026-12-08).** Where the code differs from 1106 D2 or the PR 1 row
> above, the code wins and this note says why:
>
> - **Copy keys resolve in the `nav` namespace, not `adopter-menu`.** Adopter feature
>   catalogs (`src/adopter/features/<id>/i18n/`) are LAZY (ADR 0490), and the rail
>   paints before any route loads, so an `adopter-menu` namespace would show raw keys
>   or English at first paint. An adopter feature's `navMessages` already merge into
>   `nav` eagerly (ADR 0916, `<feature id>.` prefix), and CasaVoga's renames already
>   live there (`casavoga-boards.crmLabel`). Entry `labelKey`/`hintKey` and header
>   `labelKey` are read through `navLabel`/`navHint`/`navGroupTitle` (`chrome/navText.ts`).
> - **The adopter-only fields are their own types.** `AdopterItemOverride` (adds
>   `label`, `labelKey`, `hint`, `hintKey`) and `AdopterHeaderDef` (adds `labelKey`)
>   in `chrome/navConfig/types.ts`; `ItemOverride`/`HeaderDef`, the stored shapes, are
>   unchanged. The resolver reads entry words and header keys from the adopter layer
>   object only, never from the merged layers, so a stored row cannot rename even if
>   one ever held the fields (tested with such a row). The server's
>   `validateMenuConfig` already drops them; PR 2 pins that with the route test O3.2
>   names. A first cut also filtered stored layers through a `storedLayer` copy; a
>   sabotage run showed nothing could red it (the words path never reads stored
>   layers), so it was removed rather than kept as an unwitnessed guard.
> - **A rename replaces the declared words as a pair.** An adopter `label` drops the
>   host `labelKey` (which would otherwise win), and likewise for hints.
> - **No stock file.** "Absent → `EMPTY_ADOPTER_MENU`" as 1106 D2 says. openwop-app
>   cannot ship `src/adopter/menu.ts`: `build-whitelabel-zip.sh` refuses any tracked
>   file under `src/adopter/`.
> - **The closed-world check is a test, not a boot refusal.** The loader
>   (`chrome/navConfig/adopterMenu.ts`) is entry-chunk code and refuses nothing
>   (the ADR 0916 D3 posture). MEASURED: with the validator in the loader, the
>   default build's entry was 131.9 kB gzip, 922 B over the 131.0 kB budget. The
>   check (`adopterMenuCheck.ts`) runs in `adopterMenu.test.ts` over the real file,
>   so in an adopter repo an unknown field (a `superadminOnly` written before PR 2,
>   a stored-only `tier`), a missing export or a wrong type reds the adopter's suite.
> - **The host-only budget build** (`scripts/hostOnlyBuild.mjs`) also points the
>   `/src/adopter/menu.ts` glob away, or the adopter's menu would fail its leak check.
> - **Menu settings edits against "beneath".** Choosing the value the layers below
>   already give stores no override, so showing an adopter-hidden entry writes an
>   explicit `hidden: false`. "Reset" saves an empty layer, which lands on the adopter
>   menu (under a personal reset, on the workspace default over it).
> - **PR 1 retires PLACE and HIDDEN, not the whole `adoptNav` patch.** CasaVoga's
>   OPERATOR list is O2's adopter-layer `superadminOnly`, which is PR 2. Q9's "PR 1
>   retires the `NavConfigProvider` patch" is true only after PR 2; until then
>   CasaVoga can keep OPERATOR alone in its patch.
> - **Visibility from Menu settings (review fix, #6699).** Hiding writes `true`
>   unless the layers beneath already hide the entry. Showing writes an explicit
>   `hidden: false` only over an ADOPTER hide, and never from My layout over a
>   workspace-default hide: a personal layout still cannot re-show what the
>   workspace hid, as before this PR (showing then wrote nothing). Under Workspace
>   default, `false` over an adopter hide is allowed.
> - **`hdr_*` ids belong to the stored layers.** The adopter check refuses an adopter
>   header id starting `hdr_`; Menu settings mints a new header id against the
>   layers beneath as well as the edited one, and offers Remove only for a header
>   the edited layer holds. Otherwise a new header merged into (took over) one
>   beneath it by id.
> - **"Suggested" names the layers beneath.** Under My layout an entry's
>   "Suggested: …" line now shows the workspace default's placement (over the
>   adopter's), not the stock declared group; under Workspace default it shows the
>   adopter's placement, or the stock one.
> - **Left for PR 2:** the hub tab defaults in `ModelsHubPage.tsx:41`,
>   `AccessHubPage.tsx:82`, `ChatDeploymentHubPage.tsx:41` and
>   `CampaignStudioHubPage.tsx:44` build `navLabel` from `FEATURES` without the
>   adopter layer, so an adopter rename does not reach those tab labels yet.
> - **The glob witness is a throwaway fixture in vitest,** not a committed build
>   fixture (the 1031 P1 posture): a temporary `src/adopter/menu.ts` loaded through
>   the real `import.meta.glob`, deleted before commit.

**Core-shrinking rules (PRs 10+), restated from 1106 D3 because they are where an upgrade
can break:**
- **Each moved feature gets a `toggleDefault` that is ON**, so every existing install and
  workspace keeps it with no action and nothing changes on upgrade (1106 Q4).
- **A retired id cannot simply come back.** An id in `RETIRED_TOGGLE_IDS`
  (`backend/typescript/src/features/index.ts:193`, erased at every boot at `:420`) either
  leaves that list under ADR 0820 §8.2, with the note recorded, or takes a new id.
  Reusing it otherwise would wipe every tenant's stored "off" at the next boot.
- **Deploy order (ADR 0820 §6):** production `PLAN_FEATURES.free` lists the id before the
  build that moves it ships.
- **Release notes:** a MINOR under ADR 0052, with an "Upgrading from" line saying the
  moved features stay on.

> **Added 2026-12-26 (issue 7256): the adopter layer may say which pages light an entry.**
> An `items` entry takes `activeFor` and `notUnder`, added to the feature's own lists, so
> an adopter's setup pages can light "Projects". Adopter layer only, like the words: a
> stored layer carrying them is ignored. Highlight only: no page is opened or hidden. The
> closed-world check refuses anything but a list of paths, and refuses `/` (it matches the
> chat page alone, not every page); `adopterMenu.test.ts` refuses a path with no page at or
> under it. `superadminOnly` is still PR 2.

> **PR 2 remainder as built (2026-12-29).** The adopter layer's `superadminOnly: true` is
> folded into the declared entry (`adopterNarrowed`, `resolveNav.ts`) before
> `authorityAllows`, so the rails, the command palette, the admin overview, the settings
> index and Menu settings narrow together. Where this differs from O2:
> - It applies to a `lockVisible` entry too. The lock is against `hidden`; a superadmin
>   still has Menu settings to repair a menu with.
> - `false` is refused by the check rather than ignored.
> - The Class H table is in `resolveNav.adopterLayer.test.ts`: ten entries, each with its
>   route file and the test that is refused without the right. Two refusals were missing or
>   loose and are now pinned: the audit log, and the data catalog.
> - **Still open:** the four hub pages' tab names do not take an adopter rename (their
>   `tab_*` strings win over the entry's label).

## 5. RFC verdict

**Host extension; no wire change; no RFC.** Confirmed per surface:
- the menu-config routes are `/host/openwop-app/menu-config` (non-normative);
- the brand identity is a host-extension record;
- tokens, the adopter files, i18n and the home are frontend-only;
- the operator tier reuses the existing superadmin authority and adds no capability,
  run-event field, event type, endpoint contract or auth profile;
- toggles are host feature toggles, not advertised capabilities.

Nothing here appears in `/.well-known/openwop`.

## 6. Architecture review summary (Track A)

| Category | Status | Notes |
|---|---|---|
| Boundaries & duplication | Pass, after the scope correction | Re-deciding 1106/1107 would have duplicated two accepted ADRs. The two home mechanisms are reconciled by N4. `operator` is not reused (O1) |
| Security & authorization | Pass, one open witness | Hiding is presentation; enforcement is route gates plus toggles. O4 must run before PR 2 lands |
| Data integrity | Pass | Stored layers are closed-world; retired-toggle reuse is guarded by 1106 D3 |
| Coupling | Pass | One resolver; `MenuSettingsPage` must take the merged list (PR 1) |
| Pattern compliance | Pass | The ADR 1031 seam; tokens per ADR 0171; toggles per FEATURES.md |
| Testability | Pass | Every authorization-touching PR carries a route test |
| Wire (Track B) | N/A | §5 |

## 7. Open questions, with this ADR's decision

1. **New `operator` tier, or `superadminOnly`?** `superadminOnly` (O1).
2. **Should upstream mark Class T surfaces operator-only by default?** No: an
   adopter-layer narrowing plus toggles (O2).
3. **Should a firm admin edit its own workspace menu** (today `PUT /tenant` is superadmin,
   `routes.ts:59-61`)? Not in this ADR. The adopter layer covers the default a firm sees.
   Widening the write to tenant owners is an authorization change with its own
   cross-tenant questions, so it gets a follow-up ADR if an adopter asks.
4. **Fold single-item groups upstream?** No (N2).
5. **Keep 1107 D2's element seam now that a home path exists?** Yes; the path decides
   where, the element decides what (N4).
6. **Should the logo follow a configured home?** Yes, only when one is configured (N4).
7. **What if a member can write event bindings?** A separate security PR, not a menu
   change (O4).
8. **Where does `data-health` go?** 1106 group A (N5).
9. **Which PR first?** PR 1, the adopter menu layer. It retires CasaVoga's largest
   integration edit (the `NavConfigProvider` patch) and unblocks PR 2. PR 3 can land in
   parallel.
