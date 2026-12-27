# ADR 1350 — Material 3 adaptive navigation: a rail at medium widths

Status: Accepted (2026-12-22, owner direction: "Material 3 everywhere", applied
upstream where needed). Implemented in the PR that adds it.

Date: 2026-12-22

Related: ADR 1267 (the Material 3 app look; its "Navigation wave" section),
ADR 1284 (the compact window class, under 600px), ADR 0510 Phase 3 (the
breakpoint vocabulary gate, `frontend/react/scripts/check-breakpoints.mjs`),
ADR 0510 Phase 7 (DSA-026, the admin rail's phone disclosure). Source: CasaVoga's
Material 3 grade, gaps NAV-4 to NAV-8 and LAYOUT-2.

## Context

Material 3 sizes windows in classes: compact under 600dp, medium 600–839dp,
expanded 840–1199dp, large 1200dp and up. Its navigation follows the class: a
navigation bar on compact, a navigation rail on medium, a rail or a drawer from
expanded up.

The app's shell switched at 860px. Everything from 0 to 860px got the phone
layout (the bottom bar and a modal drawer), so a 700px or 820px window drew a
bottom bar where Material 3 draws a rail. Four smaller gaps sat beside it:

- NAV-5. The collapsed rail hid its labels (screen-reader only). Material 3
  rails show a label under each icon.
- NAV-6. Nav icons were 16px in the drawer and rail and 18px in the bar;
  Material 3 draws 24dp.
- NAV-7. The selected indicator used `--app-container` (primary container) in
  the drawer and rail and `--app-container-2` (secondary container) in the
  bar: two roles for one state.
- NAV-8. A disabled menu item faded to 0.45; Material 3's disabled content
  is 0.38.

## Decision

**D1. Three layouts by window class, at 600 and 840.**

| Width | Navigation |
|---|---|
| under 600px (compact) | the bottom navigation bar, More opens the modal drawer (unchanged) |
| 600–839px (medium) | the navigation rail, always; the bottom bar and the scrim are not drawn |
| 840px and up (expanded, large) | the drawer, which the person may still collapse to the rail |

The Sidebar reads `(min-width: 600px) and (max-width: 839px)` with
`useMediaQuery` and renders the rail there, whatever the stored collapse
preference says. It does not draw the collapse toggle at medium (the drawer
cannot open there) and does not write the preference, so a person's choice
for wide windows survives a pass through medium. If the window grows from a
phone width with the drawer open, the drawer closes.

The CSS moves with it: the phone block (`.app-mobile-nav`, the off-canvas
drawer, the scrim, the toast offset over the bar) becomes `max-width: 599px`;
the desktop-only collapsed rules become `min-width: 600px` / `not all and
(max-width: 599px)`. The admin rail is a second column beside the app rail, so
it keeps its labelled disclosure below 840 (`max-width: 839px`, also in
`AdminLayout`'s `useMediaQuery`) and becomes a rail at 840.

**D2. The rail shows labels.** `NavRailItemContent` in compact mode renders the
label visibly under the icon (`nav-rail-item-rail-label`), 11px
(`--text-eyebrow`, the bar's label size) at label weight, centred, up to two
lines then clipped. It is still the link's text, so the accessible name is
unchanged. The rail widens from 64px to 80px (`--sidebar-w-collapsed`,
Material 3's rail width), and the admin icon strip takes the same width. Lock
icons and badges stay out of the rail, as before.

**D3. 24px nav icons.** Drawer, rail, admin rail and the bottom bar draw their
destination icons at 24px. The 56×32 indicator pill already fits a 24px icon.

**D4. One indicator role: `--app-container` / `--app-on-container`.** The
bottom bar's active pill moves from `--app-container-2` to the role the drawer
and rail use. A brand that wants Material 3's baseline (secondary container)
re-sets `--app-container`. A pinned agent under the Agents row keeps the quieter
`--app-container-2`: it is a child of the active parent, not a second
destination (ADR 1267's navigation wave). The theme segmented button keeps
`--app-container-2` too: it is a segmented button, not navigation.

> **CORRECTED 2026-12-23 (owner decision, NAV-7):** one indicator role
> everywhere. The owner chose `--app-container` for the navigation highlight
> ("not the yellow secondary", CasaVoga's `--app-container-2`), so the pinned
> agent under the Agents row now takes `--app-container` / `--app-on-container`
> too, and so does its guide-rail mark. It still reads as a child through its
> shorter row, smaller text and the guide rail. The theme segmented button and
> the demo-host banner keep `--app-container-2`: neither is a navigation
> indicator. Test: the ADR 1350 nav case in `appShellTokens.test.ts`.

**D5. Disabled menu items at 0.38**, app-scoped in `material3-overlays.css`
(`.tb-menu-item:disabled`); the public site keeps the stock rule.

**D6. Breakpoint vocabulary.** `check-breakpoints.mjs` adds 840 and 1200 (with
their `B − 1` forms) as the Material 3 window classes beside 600. The 861px
straggler is gone (its two uses moved to 600 and 840), so its exception entry
is removed. Other 860/720/760/900 uses (films, CMS sections, the organisations
page, the chat page, the public header) are content layouts, not the shell;
they move in their own passes (CHAT-7 for the chat).

**D7. Host UI only; no RFC.** This changes the app's CSS, two chrome components
and a build gate's vocabulary. No wire shape, schema, capability, replay or
authorization behaviour changes, so no `openwop` RFC is needed.

## Alternatives weighed

- **A modal drawer from the rail at medium** (M3 allows a menu button on the
  rail that opens the drawer). Not needed now: the collapsed rail already lists
  every destination, and the footer keeps the account row. It can be added
  later without changing D1.
- **CSS-only rail at medium** (copy every `.is-collapsed` rule into a media
  block). Rejected: about forty rules in two files would be duplicated and
  drift. The Sidebar already renders the rail from one class.
- **Secondary container for every indicator** (M3 baseline). It would change
  the drawer and rail look in every adopter, and CasaVoga's
  `--app-container-2` is a yellow. Keeping the role the drawer already uses
  changes only the phone bar; brands choose the colour through the token.
- **Keep 860.** It is not a window class; tests and adopters cannot reason about
  it, and it puts the phone layout on tablets.

## Trade-offs

- Rail labels in 80px truncate long names after two lines. `title` still shows
  the hint on hover; the accessible name is the full label.
- At 600–839 there is no theme switch or signed-out language picker in the
  rail footer (the collapsed rail already hid them on wide windows, grade-pass
  AM-7: they live in the account menu and Settings).
- Between 840 and 860 the drawer now shows where the bar used to.

## Phased plan

| Phase | Change | Status |
|---|---|---|
| P1 | D1–D6 in one PR: Sidebar + AdminLayout + NavRailPrimitives, `global.css`, `chrome/admin.css`, `material3-nav.css`, `material3-overlays.css`, `--sidebar-w-collapsed` in `tokens.css` and `tokens.json`, the breakpoint gate; tests at 599 / 600 / 839 / 840 / 1200 | this PR |

## Verification

- `styles/__tests__/appShellTokens.test.ts` (the `material3-nav.css` block):
  evaluates the shell's media queries at 599, 600, 839, 840 and 1200 and checks
  which layout each width gets; that no shell query names 860 or 861 any more;
  that the rail rules use logical properties only (RTL) and tokens only (light
  and dark follow the tokens). Known positive: the same evaluator puts the old
  `(max-width: 860px)` bar at 840, so a revert turns the case red.
- `chrome/__tests__/Sidebar.lock.test.tsx`: at each width (matchMedia stubbed)
  the Sidebar renders the drawer, the rail with visible labels, or the phone
  bar; the stored preference is untouched at medium; icons are 24px; the bar's
  indicator role matches the rail's.
- `chrome/__tests__/NavRailPrimitives.test.tsx`: a compact label is visible and
  still names the link.
- `chrome/__tests__/AdminLayout.activeAlias.test.tsx`: the admin disclosure
  query is `(max-width: 839px)`.

## Open questions for the owner

- Should medium windows get a menu button on the rail that opens the full
  drawer (M3's optional modal drawer at medium)? Not built.
- Should CasaVoga set `--app-container` to its secondary container for the
  indicator, or keep primary container? The token decides; nothing in
  CasaVoga changes until it is set.
