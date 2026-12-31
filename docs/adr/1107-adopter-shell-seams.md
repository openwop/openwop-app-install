# ADR 1107 — Adopter shell seams: the shell's organization, an adopter home, adopter wording, app-scoped tokens

Status: Accepted (2026-11-12). The user accepted the recommended answer to all
four open questions (recorded at the end). Nothing is built yet.

> **2026-12-08:** ADR 1236 §4 sets the delivery order for P1–P4 (PRs 4–8 there), and
> its N4 refines D2 (home path vs home element).

Requested in openwop/openwop-app#5788 (casavoga-0e, from CasaVoga's audit of the
signed-in app as a white-label adopter; its local version is CasaVoga ADR
CV-0187). It is the companion to #5786, whose menu and core decisions are ADR
1106. It is a separate ADR because it changes different code (the org
selection, the home route and dashboard, i18n loading, CSS tokens). The two
share only the ADR 1031 adopter seam. Host-internal and presentation-only: no
wire change, no RFC, and no authorization change.

#5788 §4's one upstream bug (Needs-you showing workflow ids) shipped in #5791.

## Context

An adopter's own pages (`src/adopter/features/*`, ADR 1031) run inside the stock
shell. Four things they need from it are missing:

1. **No shell organization.** `ui/useOrgSelection.ts` is the ONE org selector
   (18 features, rendered by `ui/OrgSelectionState.tsx`), but its choice is
   per-page `useState` that defaults to the first org. Every page asks again, so
   CasaVoga draws three pickers in three page headers. The sidebar's
   `WorkspaceSwitcher` is a different thing: it picks the workspace (the tenant,
   ADR 0015), not an organization inside it.
2. **No adopter home.** After sign-in a person lands on the stock dashboard. An
   adopter can ADD tiles (`FrontendFeature.dashboardTiles`, ADR 1031 D5), but
   not change which stock tiles are on by default (`defaultLayoutFrom` reads
   each tile's `defaultEnabled`/`defaultOrder`), and not change the landing
   route.
3. **No adopter wording for stock pages.** An adopter's i18n catalogs live in
   their own namespaces. `i18n/resources.ts` throws if one shadows an existing
   namespace, so an adopter can rename a menu entry (ADR 1106 D2) but not the
   page under it.
4. **Shared tokens move the public site.** The type and radius tokens serve both
   the app and the `.fp-*` public site. CasaVoga scoped its values with
   `:root:has(.app-shell)`. Six values had no token at all:
   - the page-title face and weight;
   - the label face and case;
   - the chip radius;
   - the focus ring;
   - the control height;
   - the in-app footer text, which today reuses the site's `footerText`.

## Decision

### D1 — The shell holds the selected organization

`useOrgSelection` keeps its contract and states, and gains one source of truth
for the choice: a shell-level `OrgSelectionProvider` mounted in the app shell.

- **Read:** a page's `initialOrgId` defaults to the shell's selection, and the
  hook still checks that the org is in the caller's list. An unknown or stale id
  falls back to the first org, as today.
- **Write:** choosing an org on any page sets the shell's selection.
- **Persistence:** per workspace, per person, in the browser only (`localStorage`
  keyed `${tenantId}:${userId}`). It is a convenience, never an authority:
  every read still goes through each route's own org check.
- **The seam:** `useShellOrg()` returns `{ orgId, setOrgId }` for adopter pages.
  A page may still render the shared picker. Q1 decides whether the shell shows
  one control of its own.

This is presentation and convenience only. It does not change which orgs a
person can read, so it is not an authorization change.

> **CORRECTED 2026-12-08 (P2, ADR 1236 PR 6): the read is a preference, not a
> seeded `initialOrgId`.** Seeding the hook's initial state would hand a page
> the stored id before its org read confirmed it, and in the three-argument
> form a FAILED read keeps the initial id, so a stored id would show beside
> `orgsFailed`. The hook instead prefers the shell's id inside the same `.then`
> that already validates the current selection: the failed state stays
> `orgsFailed: true, orgId: ''`, and a stale id falls back to the first org. An
> explicit `initialOrgId` (a deep link) still wins and, once confirmed, seeds the
> shell. Two smaller points the text above left open: the shell records only an
> org that was in the page's list, and `chrome/OrgSelectionProvider` resolves
> the workspace for the storage key only when the first consumer mounts.
> Storage key: `openwop-app.shell.org:${tenantId}:${userId}` (class `ref`,
> swept on sign-out). Tests: `frontend/react/src/ui/__tests__/shellOrg.test.tsx`,
> `backend/typescript/test/adr1107-p2-shell-org-route.test.ts`.

> **CORRECTED 2026-12-09 (P2, same PR): a module-level store, not a provider in
> the shell.** The first cut mounted `OrgSelectionProvider` in `App.tsx`. That put
> the selection module and its workspace lookup in the ENTRY chunk, and the build
> failed `check-bundle-budget` (134.1 kB gzip against 131.0 kB). `ui/shellOrg.ts`
> is now a module store imported only by `useOrgSelection` and adopter pages,
> which are lazy route chunks; `App.tsx` is unchanged. The module is a singleton,
> so every page still shares one selection. It looks up the person (the storage
> subject, which also re-keys it on sign-in and sign-out) and the workspace
> (`ensureWireTenant`) only when the first consumer mounts. It is inert unless
> the shell's root `.app-shell` is in the document, which keeps a page rendered
> on its own exactly as before; a provider gave that for free. The sign-out sweep
> still clears the key (`platform/storage.ts`). The previous note's mention of
> `chrome/OrgSelectionProvider` is superseded by this one.

### D2 — An adopter home: same address, the adopter's element

> **AMENDED 2026-11-11, before decision (#5793 part 3).** The first draft let an
> adopter move the landing route. CasaVoga built a home locally and found the
> address is known in three places: `/` redirects to `/dashboard`
> (`RootRedirect`), the sidebar logo links to `/dashboard`, and the pinned menu
> entry is declared by the dashboard feature. Keeping the address and swapping
> only the element left all three, and their tests, alone. That is the smaller
> seam, so it replaces the path option.

A new adopter seam file, `frontend/react/src/adopter/home.ts`, exporting
`ADOPTER_HOME` with two optional fields:
- **`element`:** a lazy component rendered at `/dashboard` in place of
  `DashboardPage`. The route, its tier, `RootRedirect`, the logo link and the
  pinned entry are unchanged. The adopter's home may still embed the stock
  dashboard or its tiles.
- **`tiles`:** when there is no `element`, per stock tile id
  `{ enabled?, order?, size? }` over `defaultLayoutFrom`. A person's saved
  layout still wins. An unknown tile id fails the build, because tile ids are
  persisted layout keys (ADR 1031).

Absent file means today's behaviour, byte for byte.

> **CORRECTED 2026-12-29 (P3 built, ADR 1236 PR 7).**
> - An unknown tile id does not fail the build. As for the menu and the project tabs, the
>   loader checks nothing, and the adopter's own test runs `adopterHomeProblems` over the
>   real value. At runtime an unknown id does nothing.
> - The file is read when `/dashboard` opens (`features/dashboard/adopterHome.ts`), so the
>   entry chunk does not grow with it, and a home with an `element` never downloads the
>   stock dashboard.
> - The sidebar logo now follows `VITE_BRAND_APP_HOME_PATH` (ADR 1236 N4).

### D3 — Adopter wording for the shell's own namespaces

A new adopter seam file, `frontend/react/src/adopter/i18n/overrides/<locale>.ts`,
exporting `{ [namespace]: { [key]: string } }`. It is merged over the stock
catalogs after they load, by i18next `addResourceBundle(…, deep, overwrite)`.
Three rules keep it honest:
- **The key must exist upstream.** An override of a missing key fails the build,
  so a renamed upstream key cannot silently leave adopter text dead.
- **Placeholders must match.** The override's `{{param}}` set must equal the
  stock string's, or the build fails.
- **Scope:** it covers every namespace except the two that carry security or
  legal copy, `auth` and `consent`, which an adopter could otherwise rewrite
  into a false claim (Q2). Error messages are out of its reach anyway: the
  server localizes them (ADR 0143).

The duplicate-namespace guard stays: an adopter still cannot replace a whole
namespace, only named keys in it.

> **CORRECTED 2026-12-08 (P4, ADR 1236 PR 8): merged as each catalog loads, not
> by a post-load `addResourceBundle`.** Most namespaces are lazy (ADR 0490 and its
> locale follow-up): they reach i18next through the on-demand backend in
> `i18n/index.ts`. Adding an override bundle for a namespace that has not loaded
> yet would make i18next treat the namespace as present, so the backend would
> never fetch the stock catalog and every other key in it would render raw. The
> overrides are therefore applied in `i18n/resources.ts` at each place a catalog
> is produced (the eager `en` bundle, each lazy `en` namespace, a lazy locale's
> shell chunk and each lazy locale namespace), with the same deep-overwrite
> result. Also settled in P4: the file exports `const overrides`; the build rules
> are check 6 of `scripts/check-i18n.mjs` (the file must be literal so the gate
> can read it); the runtime loader `i18n/adopterOverrides.ts` re-refuses `auth`
> and `consent`; and the key and placeholders are checked against the stock
> catalog of the override's own locale (cross-locale parity already makes the key
> sets equal). The merge is compiled in only when the directory
> `src/adopter/i18n/overrides/` exists: `vite.config.ts` defines the build constant
> `__ADOPTER_WORDING__` from that check, and with it false the merge code and the
> override module fold out of the bundle. The stock i18n chunk is therefore
> byte-identical, which mattered because it was within 70 B of its 156 kB budget
> and the always-on version added about 530 B gzip.

### D4 — App-scoped tokens, and the six missing ones

**Scoping.** The app gets aliases `--app-<token>` that fall back to the shared
token (for example `--app-text-body: var(--text-body)`). The app's rules read
the alias. A brand can then set `--app-*` to restyle the app without moving the
`.fp-*` site, or set the shared token to move both. `:root:has(.app-shell)`
scoping stops being necessary.

**New tokens,** each defaulting to today's computed value, so the stock build
does not change:

| Token | Today |
|---|---|
| `--page-title-font`, `--page-title-weight` | `.page-header__title` uses `var(--sans)` at `--weight-marquee` |
| `--label-font`, `--label-case` | field labels, group names and select values: mono, uppercase |
| `--chip-radius` | pills by rule |
| `--focus-ring-color`, `--focus-ring-width`, `--focus-ring-offset` | set per component |
| `--control-height` | 32–36px; follows `--hit-target` after this |

**App footer.** The brand config gains `appFooterText`, which may be empty, and
`--app-footer-font` and `--app-footer-case`. The site's `footerText` stays the
public site's.

**Status chips.** `StatusBadge` (a filled block) and `.chip` (an outlined pill)
are two status primitives. DESIGN.md picks one for status (Q3), and the other
becomes a migration with a ratchet.

The sidebar foot overlapping the last entries at a larger type scale is checked
in a browser in the D4 PR. It is not guessed from CSS.

> **CORRECTED 2026-12-08 (P1a as built, ADR 1236 PR 4).** Where the code differs
> from D4 above, the code wins:
>
> - **The app does not read the aliases rule by rule.** Rewriting app rules to
>   `var(--app-*)` cannot separate the app from the public site: the base controls,
>   chat and dialogs are one set of rules drawn in both shells, and the app's
>   dialogs, menus and toasts portal to `<body>`, outside `.app-shell`. Instead
>   `body:has(.app-shell)` points each shared type and radius token at its alias
>   (13: the three faces, the seven sizes, `--radius`, `--radius-lg`,
>   `--radius-pill`). The public shell never renders beside `.app-shell`, and the
>   CMS preview is an iframe, so `.fp-*` keeps the shared tokens. For an adopter the
>   result is what D4 promised: set `--app-*`, and no `:root:has(.app-shell)` rule.
> - **The new tokens are brand-facing `--app-*` aliases, all unset** (corrected
>   again the same day after review of #6692): `--app-page-title-font/-weight`,
>   `--app-label-font/-case`, `--app-chip-radius`, `--app-focus-ring-color/-width/-offset`
>   and `--app-control-height`. A first cut put `--focus-ring-color` and the rest on
>   `:root`, but the global ring, `label`, `.chip`, `.inline-link` and `.linklike` are
>   also drawn on the public site, so a brand value would have moved it, and would
>   have replaced the `.fp-tone--inverse` band's lighter ring colour. Now the base
>   token is defined only in the shell-scope block, from the alias; rules read it with
>   today's value as the fallback, so public rules never see a brand value.
> - **Floors:** rings are `max(2px, …)` (the bold-focus pref `max(3px, width + 1px)`),
>   and control heights `max(24px, …)` (WCAG 2.5.8), so a brand cannot remove either.
> - **Font scale:** a size alias must be written `calc(<px> * var(--font-scale, 1))`; a
>   bare literal ignores the person's font-scale pref. Documented in DESIGN.md §2 and
>   tested, not enforced: a scale applied in the shell block would double-scale the
>   unset aliases, which are already scaled.
> - **Reach:** the shell scope is `body:has(.app-shell, .app-gate)`, so it covers the
>   signed-in shell, its portals and the sign-in wall. It does not cover the
>   route-loading skeleton drawn before either mounts, `site`-tier routes (`SiteShell`
>   is a `.public-shell`), or the first paint of a hard load. Browsers without `:has()`
>   draw the stock look and ignore the aliases.
> - **Select values are not mono or uppercase** in the code (`input, textarea,
>   select` is `var(--sans)` with no case), so `--label-*` does not touch `select`.
> - **`--control-height` is `36px`,** and only the 36px controls read it. The 30px
>   sidebar-head and 32px controls keep their literals, and so do the round 36px
>   chat buttons, whose width is the same number.
> - **Focus rings:** 13 of the 89 `:focus-visible` rules in `global.css` move (the
>   app rules that drew exactly `2px solid var(--clay-text)` at `2px`). The public
>   rules with that value and every other value stay as they are.
> - `--app-footer-*` and `appFooterText` are P1b (ADR 1236 PR 5).

## Alternatives

- **Org in the URL** (`?org=` on every page) instead of shell state. Rejected as
  the default: it changes every org-scoped route's URL and breaks saved links.
  Pages that already take an org in their path keep doing so and seed the shell.
- **Let an adopter replace whole namespaces.** Rejected: one missed key falls
  back to the raw key on screen, and upstream keys keep changing.
- **Adopter CSS overrides by selector** (what CasaVoga does now). Rejected:
  selector overrides break silently when markup changes. Tokens are the
  contract.

## Phases

| Phase | What | Tests / witnesses |
|---|---|---|
| P0 | This ADR, Proposed | — |
| P1 | D4 tokens: app aliases, the six new tokens, `appFooterText` | `check-css-tokens` resolves every new token. A computed-style test shows the stock values unchanged. A brand fixture sets `--app-text-body` and the `.fp-*` site's computed size stays the same. DESIGN.md updated |
| P2 | D1 shell org | Hook test: a choice on page A is page B's initial; a stale stored id falls back to the first org; a failed org read keeps the `orgsFailed` state (`OrgSelectionState` order). Route test: a stored id for an org the person cannot read changes nothing server-side |
| P3 | D2 adopter home | A fixture `element` renders at `/dashboard`, and `/`, the logo and the pinned entry still reach it. An unknown tile id fails the build. A saved personal layout beats `tiles`. An absent file reproduces today's dashboard (`defaultLayoutFrom` parity) |
| P4 | D3 wording overrides | Build fixture: a missing key fails, mismatched placeholders fail, and an `auth` override fails. A real override shows in the page. 4-locale parity unchanged. **Done 2026-12-08 (ADR 1236 PR 8):** `scripts/__tests__/adopterWordingGate.test.ts`, `src/i18n/__tests__/adopterOverrides.test.ts` |
| P5 | CasaVoga swaps its three header pickers, its `:root:has(.app-shell)` rules and its class overrides for the seams | CasaVoga's own tests; then it drops CV-0187's local version |

## Open questions (the user's decisions)

1. **Shell org control:** a picker in the shell header for every org-scoped page,
   or only the shared state, with pages keeping their own picker?
2. **Wording scope:** exclude `auth` and `consent` from adopter overrides, or
   allow everything?
3. **One status primitive:** filled `StatusBadge` or outlined `.chip`?
4. **Home:** an adopter element at `/dashboard`, keeping the address (recommended,
   from #5793 part 3), or a separate landing path?

## Decisions (2026-11-12)

The user accepted the recommended answer to each question:

1. **Shell org control:** shared state only. Pages keep the shared picker; the
   shell adds no header control (the sidebar's workspace switcher already sits
   there, and a second switcher would blur workspace and organization). A header
   control can be added later without breaking anything.
2. **Wording scope:** `auth` and `consent` are excluded from adopter overrides.
3. **One status primitive:** `.chip` (in 256 production `.tsx` files against 36
   for `StatusBadge`; DESIGN.md §7). `StatusBadge` migrates to it under a
   no-growth ratchet.
4. **Home:** an adopter element at `/dashboard`, keeping the address (D2 as
   amended).
