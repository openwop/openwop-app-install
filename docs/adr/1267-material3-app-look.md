# ADR 1267 — A Material 3 look for the signed-in app

Status: Accepted (2026-12-19, user direction). Implemented in the PR that adds it (P1).
D5 reversed 2026-12-20 by the owner: labels move into the outline notch ("D5
reversal" below).

Date: 2026-12-19

Related: ADR 1107 D4 and ADR 1236 PR 4 (the app-scoped `--app-*` tokens and the
shell scope), ADR 0510 (the design-system layers), ADR 0916 (`--rule-control`),
#5883 (the drawn select arrow). Design source: the user's Material 3 kit canvas,
<https://claude.ai/artifact/JFRszQowjzrBX9XtK8VC5d> (drawn in CasaVoga's colours;
upstream takes only its shapes, never its hex values).

## Context

The user graded the admin screens "F or D-": text-heavy, unpolished form fields,
plain open/close sections, and walls of underlined links. The stock look draws a
36px field with an 8px corner and a faint `--rule` border, mono uppercase 10.5px
labels, `<details>` with the browser's triangle and no surface, 8px-cornered
buttons, outlined alerts, and 2px-cornered mono status badges.

Every adopter runs this shell, so the fix belongs upstream, and it has to be
re-brandable: CasaVoga sets its own values for the new tokens.

## Decision

**D1. One app-scoped layer, `styles/primitives/material3.css`.** Imported after
the ADR 0510 primitives. Every selector starts with
`:where(body:has(.app-shell, .app-gate))`: the public site, the CMS preview and
browsers without `:has()` keep the stock look, and the prefix adds no
specificity. Element rules are (0,0,1), the weight of the stock `input`/`button`
rules and later than them, so they replace those; a feature's own class rule
(0,1,0) still wins, which leaves the chat composer, the command palette input and
the canvas editors as they were.

**D2. Thirteen brand-facing tokens, SET by default** (unlike the ADR 1107 shell
tokens, which are `initial`): `--app-field-height` 48px, `--app-field-radius` 4px,
`--app-field-outline`, `--app-field-outline-hover`, `--app-section-radius` 12px,
`--app-button-radius` (the app pill radius), `--app-container`,
`--app-on-container`, `--app-container-2`, `--app-on-container-2`,
`--app-surface-low`, `--app-surface-container`, `--app-state-hover`. The colours
are `color-mix(in oklab, …)` over `--clay`, `--clay-text`, `--paper`, `--paper-2`
and `--ink`, so they follow the dark theme and a re-branded clay with no
per-theme copy. The base tokens (same names without `app-`) are mapped only in
the shell-scope block of `global.css`, the ADR 1107 pattern, so a brand value
never reaches the public site. Defaults and uses: DESIGN.md "Material 3 app look".

**D3. What changes.**

1. Fields (`input` other than checkbox/radio/range/colour/file/buttons, `select`,
   `textarea`, `.ui-input`): Material 3 outlined. 48px minimum, 4px corner,
   16px inline padding, 14px text, a 1px outline at 3:1 or more that darkens on
   hover; on focus a 2px outline in the focus-ring colour drawn over the border,
   inside the box (no layout shift, nothing to clip); errors (`aria-invalid`) in
   `--color-danger-text` with an inner ring; disabled on `--surface-low` instead
   of a whole-control fade. Textareas read in the sans unless they ask for code
   (`spellcheck="false"` or a code/json/mono/yaml class). The select keeps the
   drawn arrow, moved to the new padding.
2. Labels sit in the outline's notch (D5 reversal, below). A label the notch
   cannot reach stays above the field: 13px medium in `--ink-2`, sentence case.
   `--app-label-font` / `--app-label-case` still win when a brand sets them.
   Helper and error text: 12px under the field. The inline form rows re-derive
   `--control-block` and `--field-label-block` so buttons still line up.
3. Sections: a plain `<details>` is an expansion panel: a `--surface-low` card
   with a hairline and `--section-radius`, a 56px summary with a hover state
   layer, and a drawn chevron that turns 180° when open (no transition under
   reduced motion). Left alone: menus (`.pin-menu`, `*menu*`), public `fp-*`,
   the twelve details that style themselves, and any whose summary has a
   component class (`__`, `-summary`). A `.surface-card` details keeps its card
   and gets only the summary row.
4. Buttons: 40px pills (`--button-radius`), 24px inline padding, 14px medium.
   Filled = the bare button / `variant="primary"` / `.btn-accent-solid`; tonal =
   `.btn-accent` on `--container`; outlined = `.secondary`, accent label on a
   transparent fill. `.btn-sm` is 32px. Only buttons that are plainly one of those
   treatments take the size: unclassed, utility-only (`u-…`), submits that are not
   link/ghost/chip/tab, and the variant classes. `.btn-ghost` (text) is unchanged:
   it also draws list rows and icon buttons.
5. Banners: `.alert` (and so `<Notice>`) is a tonal banner, no border,
   `--section-radius`, prose line height, the text held to 72ch. Info sits on
   `--container`, a toneless alert on `--container-2`. `<Notice>` gains optional
   `title` (a bold first line) and `actions` (buttons under the text), and the
   info variant now has its icon. Toasts and chat system lines are excluded.
6. Status chips: `.status-badge` is an 8px (`--radius`) tonal chip, its fill mixed
   from its own text colour, sentence-case sans; `<StatusBadge>` draws a tone icon
   beside the words.
7. The `<Combobox>` popup is a Material 3 menu: `--surface-container`, 48px rows,
   a state layer on hover.

**D4. Not done here.** No shared "settings index / list of links" component
exists upstream (`.list-row` is a data list), so item 5 of the request has no
seam to restyle; adopter link lists are the adopter's own markup. Tabs, the text
button and the side navigation are unchanged.

**D5 (superseded 2026-12-20). Labels are not moved into the border.** A floating outlined label needs the
label after the input or a wrapper in every form; that is a markup change across
hundreds of call sites. Above-field labels are a documented Material 3 variant.

### D5 reversal (2026-12-20): labels in the outline notch

The owner decided that field labels move into the outline, as stock Material 3
outlined text fields draw them: the label sits in a gap in the top border, 12px,
on the colour of the surface the field sits on (the Setup canvas, "Project name").

**R1. Always floated.** The label sits in the notch whether or not the field has a
value or focus. A floating label (resting inside the field like a placeholder and
rising on focus or input) needs to know "has a value": `:placeholder-shown` cannot
tell for a select, a Combobox or a field with a real placeholder, so it needs
script, or a dummy placeholder in every form. An always-floated label needs no
script, keeps every placeholder and hint visible under it, never moves under the
pointer, and is a state M3 itself draws (the populated field). The cost is the
empty field's resting look, which M3 draws with the label inside; we do not.

**R2. The label stays the control's real `<label>`**, associated by `htmlFor` (or
by wrapping), so the accessible name is unchanged; it is only placed. It is never
replaced by placeholder text.

**R3. CSS places it, in flow.** The label is `fit-content` wide, starts 12px in
with 4px of padding (so its text lines up with the field's 16px text inset), and a
negative bottom margin of half its 16px line pulls the field's outline up to the
label's middle; `position: relative; z-index: 1` paints it over the outline and
over the focus outline. No absolute positioning, so the wrapper needs no
`position` and the help and error lines below are untouched. Logical properties
only, so RTL mirrors it. The wrapper's own row gap is set to 0 (help and error keep
their top margin), and inline form rows now move their buttons down by the
overhang only (`--field-label-block` is half the label line).

**R4. The notch background is two halves**: `--field-notch-bg` (the surface above
the outline) over `--field-notch-fill` (the field's fill below it), a hard-stop
gradient. Surfaces declare their own: the page, cards and dialogs `--paper`,
`.surface-inset` `--paper-2`, an expansion panel `--surface-low`; a disabled field
sets the fill half to `--surface-low`. A surface that paints a different background
(an adopter's, or a later M3 wave's) sets `--field-notch-bg` next to its
`background`. We do not guess the surface from the DOM: CSS cannot read an
ancestor's background.

**R5. States** follow the control after the label: focus (`:focus-within`) gives
the label the focus-ring colour, `aria-invalid="true"` (on the control or inside
the Combobox wrap) the danger colour, `:disabled` `--ink-3`. Forced colours paint
the label on `Canvas`.

**R6. Long labels** truncate with an ellipsis at the field's width less the 12px
side insets. The DOM text stays whole, so the accessible name is the full label,
and `<Field>` sets `title` to the full text when the label is plain text (a label
that is a React node gets none). We chose `title` over repeating the label as a
supporting line: it costs no layout, and a screen reader does not hear the words
twice. Hand-built labels get no `title` from CSS; their authors add one, or move
to `<Field>`.

**R7. Which markup is notched**: the label directly before a text control (an
input other than checkbox, radio, range, colour, file, search and the button
types; a select; a textarea; the `<Combobox>` wrap), in

- A. `.field > label:first-child` + control: `<Field>`, `TextField`,
  `SelectField`, `TextareaField`, `<Combobox>`, and hand-built `.field` wrappers;
- B. a wrapper holding only that label and the control (`.cv-editor__field`, …);
- C. the same plus one help or error line after the control (`.field-help`,
  `.field-error`, or a class containing `help`, `error` or `hint`);
- D. a wrapping `<label>` whose first child is a caption `<span>` and whose next
  child is the control (`<label class="u-grid u-gap-1"><span>…</span><input/></label>`).

Not notched: visually hidden labels (`.sr-only`, `.visually-hidden`); the opt-out
(`<Field labelPlacement="above">`, class `field--label-above`); labels in a
horizontal row (a parent `.u-flex` without `.u-flex-col`, `.u-iflex`, `.u-row`,
`.u-items-center`, `.u-items-baseline`, or a class containing `sort` or
`toolbar`), and wrapping labels that are themselves such a row. Checkboxes, radios,
switches, sliders, file inputs, segmented controls and search pills keep their own
label placement because they are not text controls.

Inventory of `<label>` elements in non-test `.tsx` under `frontend/react/src`
(a TypeScript AST scan, 2026-12-20), besides 644 `<TextField>`, `<SelectField>`
and `<TextareaField>` uses and 103 `<Field>` uses (all pattern A):

| Pattern | Sites | Notched |
|---|---|---|
| wrapping label, caption `<span>` then control (D) | 315 | 288; not 22 labels that are a flex row and 5 visually hidden ones |
| `label` + control siblings (A in a `.field`, B, C) | 48 | 20, where the label is first in a wrapper that holds only it, the control and at most one help line; not 5 visually hidden, 1 in a sort bar, and 22 set in a form or editor beside other fields |
| wrapping label, bare text then control (`<label>{t('x')}<input/></label>`) | 63 | no: CSS cannot place a text node |
| wrapping label, other first child (a heading, a div) | 24 | no |
| checkbox, radio, range or file inside or beside a label | 127 | no, by design |
| other (a label before a custom control, a group, or nothing) | 26 | no |

The bare-text and other wrapping labels, and sibling labels set directly in a
multi-field form, keep the above-field label of D3 item 2. Moving one is a markup
change at the call site: wrap the caption in a `<span>` (pattern D), or use
`<Field>`.

**R8. Adopter contract.** A form kit gets the notch by producing one of the shapes
in R7, with the `<label>` (or caption span) and the control as adjacent siblings
and nothing between them; by setting `--field-notch-bg` on each surface that paints
its own background; and by `field--label-above` (`labelPlacement="above"`) to opt
a field out. Brand seams are unchanged: `--app-label-font` and `--app-label-case`
still apply to the notched label.

## Alternatives weighed

- **Edit the stock rules in `global.css` in place** with token fallbacks equal to
  the old values (the ADR 1107 pattern for the nine shell tokens). It keeps the
  public site, but the change is spread over a dozen rules in a 14,000-line file
  and the stock app value would have to stay the old one. The point here is a new
  stock look, so one reviewable layer is clearer.
- **Real specificity** (`body:has(...) input`): would beat every feature's class
  rule and restyle the bespoke inputs. Rejected.
- **Restyle everywhere, public site included.** The ADR 1107 tests and adopters'
  public pages rely on the shared tokens; rejected.

## Risks

- A feature button or field that relied on the stock 36px size and has no class
  of its own grows to 40/48px. Mitigation: class rules still win. Checked by
  screenshot (light and dark, 1280 and 390px) on the design-system gallery, an
  injected fixture of panels, banners, chips and a form, and the settings page;
  the signed-in admin pages with real data were not reached locally, so the
  `visual-review` rebaseline is where the rest is looked at.
- `color-mix(… currentColor …)` in the status chip needs Chromium 111 / Safari 16.2
  / Firefox 113; older browsers fall back to no fill, still legible.

## Tests

- `styles/__tests__/appShellTokens.test.ts`: the thirteen aliases are set on
  `:root`, mapped only in the shell scope, read by `material3.css`, resolve to the
  stock values in the app and to nothing on the public site, and every
  `material3.css` selector is app-scoped.
- `ui/__tests__/ui.test.tsx`: `<StatusBadge>` icon, `<Notice title actions>`.
- `ui/__tests__/FieldNotch.test.tsx` (D5 reversal): the `<Field>` shape (label
  first, control next, `htmlFor`), a long label's full text and `title`, the
  opt-out class, the checkbox left alone, and the stylesheet half of the contract
  (control list, ellipsis, logical insets, the two-half notch, state colours).
- The build's token gates: `check-dtcg-parity`, `check-css-tokens`,
  `check-color-mix-space`, `check-spacing-literals`, `check-typography-literals`.

## Wave 2 tokens

Wave 2 adds the rest of the Material 3 foundation so the component waves
(navigation, lists, cards, tables, dialogs, selection controls, text blocks) read
tokens instead of literals. All are set on `:root` in `foundations/tokens.css`,
mirrored in `tokens.json`, and listed in `DESIGN.md`. Nothing reads them yet:
this step adds tokens only and restyles no component.

- Shape: `--app-shape-xs` 4px, `-sm` 8px, `-md` 12px, `-lg` 16px, `-xl` 28px,
  `-full` 999px.
- Elevation: `--app-elev-0` none; `--app-elev-1..3` are M3 two-layer shadows (a
  key shadow in `--ink-shadow` plus an ambient one at half of it), so they follow
  the dark theme's stronger `--ink-shadow`.
- State layers: `--app-state-focus` and `--app-state-pressed` (`--ink` 10%),
  `--app-state-dragged` (16%), beside wave 1's `--app-state-hover` (7%).
- Surfaces: `--app-surface-high` and `--app-surface-highest` mix `--ink` 4% and
  8% into `--paper-2`. Because `--ink` swaps with the theme they step darker in
  light and lighter in dark, like M3 surface containers. `--app-outline-variant`
  (`--ink` 16% over `--paper`) is the quiet divider; it is decorative and lighter
  than `--app-field-outline`, so it never marks a control's boundary.
  `--app-scrim` is `--ink` 32% over transparent in light; dark uses `--paper` 64%,
  the only wave-2 token with a dark value, because `--ink` is light there.
- Type: `--app-line-body` 1.5, `--app-line-title` 1.3, `--app-weight-title` 600,
  `--app-weight-label` 500, `--app-tracking-label` 0.01em, `--app-measure` 72ch.
- Motion: `--app-ease` `cubic-bezier(0.2, 0, 0, 1)`, `--app-dur-short` 150ms,
  `--app-dur-medium` 250ms. Rules that use them must honour
  `prefers-reduced-motion`.
- Layout: `--app-nav-item-height` 48px, `--app-list-item-height` 56px,
  `--app-top-bar-height` 64px, `--app-dialog-radius` (`--app-shape-xl`),
  `--app-card-radius` (`--app-shape-md`).

Unlike the wave-1 aliases these have no shell-scope base copy: each component
file is app-scoped itself, so the public site never draws them.

## Wave 3: overlays

`styles/primitives/material3-overlays.css`, imported right after material3.css,
app-scoped like it, reading the wave-2 tokens. CSS only; no component changed.

- **Dialogs.** The `<Modal>` scrims (`.hire-scrim`, its default; `.modal-backdrop`;
  the sign-in scrim; the pack browser) are a flat `--app-scrim`, no blur. The
  dialog box is `--app-surface-high` with `--app-dialog-radius` (28px) and
  `--app-elev-3`, 24px padding. The first heading is the headline (22px regular,
  title leading); `<ConfirmDialog>`'s body is the supporting text (14px,
  `--ink-2`). Actions sit right-aligned 8px apart; the outlined secondary
  (Cancel, Back) is a text button there, while the filled primary and the
  outlined destructive action keep their look. On a phone (<600px) a dialog
  that holds a form goes full screen with its actions pinned to the bottom; a
  short dialog stays a basic dialog; dialog actions are 44px. The artifact,
  board and workbench dialogs keep their own padding and layout; the sign-in
  dialog keeps its clay aura and entrance on the new surface; the avatar editor
  panel and the legacy `.modal` take the surface too.
- **Side sheets.** The agent, storefront, network and notifications drawers are
  modal side sheets: `--app-surface-low`, 16px corners on the open edge,
  `--app-elev-1`, the flat scrim (the notifications drawer keeps its clear
  desktop scrim). Square at full width under 720px. The CAD assist drawer is a
  floating sheet card. The chat session history and the builder history are
  in-page rails, not overlays, and are left to the navigation and list waves.
- **Menus.** ui/Menu, the account menu, the workflow card menu, the pin menu
  and the combobox popup: `--app-surface-container`, `--app-shape-xs`,
  `--app-elev-2`, 8px top and bottom, 48px rows with a hover state layer edge to
  edge, a focus layer plus ring, dividers in `--app-outline-variant`;
  destructive items keep the danger label. The pair-builder insert popover takes
  the menu surface with card corners.
- **Command palette** as a search view: 28px corners on `--app-surface-high`, a
  56px search row whose focus shows as a 2px accent rule under it (the stock
  field outline no longer reaches the search input), 48px pill rows, the active
  row on `--container`, the group as a quiet sentence-case label; full screen on
  a phone.
- **Tooltips.** `.tooltip-bubble` (labels a control) is a plain tooltip on the
  inverse surface (`--ink` / `--paper`), 4px corners. `.info-tip-bubble` (a
  sentence of explanation) is a rich tooltip on `--app-surface-container`, 12px
  corners, `--app-elev-2`.
- **Toasts** are snackbars: one inverse surface for every variant (the icon
  shape still tells success, info and error apart), 4px corners, `--app-elev-3`,
  a 48px row; the action is a text button in an inverse accent
  (`--clay` 45% into `--paper`), the close an icon button; full width less 16px
  and 44px controls on a phone.
- **Motion.** Scrims fade (`--app-dur-short`), dialogs and the search view fade
  and settle from 96% and sheets slide in from their edge (`--app-dur-medium`,
  `--app-ease`), menus and tooltips fade, snackbars rise. Enter only, since the
  components unmount on close; declared under `prefers-reduced-motion:
  no-preference` and skipped when the app's Reduce motion preference is on.

Test: `src/styles/__tests__/material3Overlays.test.ts` (import order, scope,
motion gating, tokens only).

## Pack screens

Front-end plugin packs (RFC 0117) run in a sandboxed, opaque-origin frame under a
deny-egress policy (`default-src 'none'`, no `connect-src`, inline styles only), so
they cannot see the app's CSS. They get the look in two messages from `PluginFrame`
(`features/ui-plugins/pluginTheme.ts`):

1. The core `host.themeChanged` with exactly `{ theme: 'light' | 'dark' }`, the
   payload RFC 0117 §3 documents.
2. Right after it, `x-openwop-app.themeTokens` with `{ theme, tokens }`. This is a
   host extension under RFC 0117's clause "A host MAY extend the vocabulary with
   host-namespaced methods (`x-<host>.*`); plugins MUST treat unknown host extensions
   as absent", and the spec's rule that a plugin MUST tolerate unknown event names.
   It is non-normative and openwop-app only.

`tokens` holds a fixed list of Material 3 roles (primary and its containers,
surfaces, outlines, the hover layer, three shapes), each read from the app's own
tokens at send time, so every adopter's brand reaches pack screens through its
existing brand CSS. Colours are resolved through a probe element's computed `color`
and must match a concrete colour function or hex; shapes must be plain lengths. A
role that fails the filter is left out and the plugin keeps its own default. Nothing
secret is in the list, and the plugin applies the values with
`style.setProperty`, so no host-written CSS runs in the frame.

Rejected: a token map on `host.themeChanged` (undefined keys on a core event become
an unwritten standard other hosts cannot rely on); injecting a stylesheet by URL or
`srcdoc` (the deny-egress policy blocks the URL, and rewriting the signed bundle
breaks pack signing); a theme endpoint the plugin fetches (needs a `connect-src`
hole for every plugin).

No RFC is needed for the extension. Promote it to an amendment of RFC 0117 (an
optional, capability-advertised token map) when a second host or a third-party pack
author needs brand tokens; the role list here is the starting schema.

## Wave 2: controls (`primitives/material3-controls.css`)

Imported straight after `material3.css`; same scope and weight rules.

- **State layers.** The button family (filled, tonal, outlined, text, icon,
  chips, tabs, segments, step links, the FAB) paints hover, focus and pressed as
  an inset box-shadow the size of the box in `--app-state-hover/-focus/-pressed`.
  It sits over any fill, follows the corner, and a component's own
  `background:` hover cannot erase it. The pills keep their rest fill under it.
- **Text button.** Every `.btn-ghost`/`.ghost` loses the clay wash and hairline
  on hover. A ghost that is plainly a button (the class alone, with `.btn-sm`, or
  with utilities, which is what `<Button variant="quiet">` writes) is a 40px pill
  (32px small) with the accent label. Start-aligned and full-width ghosts are
  rows and keep their shape and ink.
- **Icon buttons.** `.icon-button` and every `<IconButton>` (recognised by its
  markup, whatever class it was given) are 40px round in `--ink-2`, with a 48px
  touch target on coarse pointers. `<IconButton variant>` adds `filled`, `tonal`
  and `outlined`; the default `standard` adds no class. A pressed toggle is tonal.
- **Chips.** All chips take 8px corners (`--app-chip-radius` still wins) and the
  label weight. Static chips stay compact tonal labels. Button and link chips are
  32px assist/filter chips, outlined on a clear fill; tone variants keep their
  fill and no longer flash `--paper` on hover. Selected (`aria-pressed`,
  `-checked`, `-selected`, `.is-selected`) is `--container` with a drawn check
  unless the chip leads with an icon. A chip with `.chip-remove` is an outlined
  input chip whose remove control is a 24px round target (44px on touch).
- **Tabs.** 48px, `--ink-2` labels, a 3px top-rounded indicator under the label
  drawn as a border (it survives forced colours). The row's divider is an inset
  shadow in `--app-outline-variant`, so below 760px the row scrolls instead of
  wrapping without clipping the indicator. A tab row inside a tab panel is a
  secondary row (full-width 2px indicator, ink label). Vertical tabs are
  navigation-drawer items (48px pills, the selected one on `--container`; an
  outline marks it in forced colours) and group names are quiet sans labels; the
  hub's narrow fallback is a scrolling primary row.
- **Segmented buttons.** A 40px outlined pill (44px on touch; the sidebar theme
  switch stays compact on a fine pointer); the selected segment is `--container`
  with a drawn check, which replaces the leading icon when the segment also has a
  text label (`<ViewToggle>`).
- **Step rail.** Outlined `--app-card-radius` cards with a round step number; the
  current step is `--container` with a filled number.
- **FAB.** The chat launcher (`.chat-pocket-launcher`) is an extended FAB: 56px,
  `--app-shape-lg`, `--container`, `--app-elev-3`. The app-builder preview's
  `.canvas-ab__fab` draws the user's app in its own theme and is left alone.

Selected fills (`--container`) measure about 1.2:1 against the card, as Material 3
tonal fills do; selection is also carried by the check (segments and filter
chips), the weight bump, or the indicator (tabs, 4:1), never by the fill alone.

## Navigation wave

`styles/primitives/material3-nav.css`, imported right after `material3.css`, with
the same app scope and zero added weight. It supersedes D4's "the side navigation
is unchanged".

- Drawer (`.app-sidebar`): `--app-surface-low`, 48px items (`--app-nav-item-height`)
  with a full-pill active indicator in `--app-container` / `--app-on-container`
  and a heavier icon stroke (the outline icon set has no filled variant), a 12px
  inset, state layers on hover and press, focus drawn inside the item. Section
  headings are 14px medium sans labels in `--ink-2`, sentence case unless a brand
  sets `--app-label-case`/`--app-label-font`; their chevrons turn with
  `--app-ease` only when motion is allowed.
- Workspace switcher: a filled card (`--app-surface-container`, `--app-shape-lg`).
  Search: a filled pill search bar. Footer: one grid (theme segmented pill, then
  the signed-out accessibility button and language pill, then the account row);
  the bell is a 40px icon button.
- Collapsed: a navigation rail, a 56x32 pill indicator around the icon. The
  admin icon strip widens from 44px to 56px for it.
  > **CORRECTED 2026-12-22 (ADR 1350):** the rail now shows its labels, is 80px
  > wide (the admin strip too), draws 24px icons, and is the layout at
  > 600–839px; the phone layout is under 600px, not 860px.
- Admin rail: the same item and heading treatment, a quiet title, 40px circular
  collapse button; on a phone the disclosure row is a 56px tonal card.
- Phone: the bottom bar is a Material 3 navigation bar (`--app-surface-container`,
  `--app-elev-2`, the active icon in a `--app-container-2` pill, label under it;
  ADR 1350 D4 moved the pill to `--app-container`, the drawer's role);
  the drawer is modal with rounded end corners and `--app-scrim`.
- The chat header is a 64px top app bar (`--app-top-bar-height`). The admin back
  link (`.page-header__back`) is a text button. The chrome banner
  (`.demo-host-banner`) is a sans banner on `--app-container-2`.
- `NavRailPrimitives`' `nav-rail-*` classes, which had no rules, now carry the
  shared heading-toggle and icon/label rules.

Test: `styles/__tests__/material3Nav.test.ts` (scope, load order, reduced motion,
`nav-rail-*` coverage, tokens only).

## Token fixes from CasaVoga's Material 3 grade (2026-12-22)

CasaVoga's Material 3 forms grade listed three host tokens it inherits.

- **MOTION-1, implemented.** In the app scope `--ease-standard` is now
  `var(--app-ease)`, Material 3's standard curve, so all of its users in the
  app move with it. It is set in the `body:has(.app-shell, .app-gate)` block of
  `primitives/material3.css`, not with the aliases in `global.css`, whose set
  `appShellTokens.test.ts` pins to the `--x: var(--app-x)` pairs. The public
  site keeps the brand curve on `:root`, for the same reason D1 keeps the stock
  look there.
- **LAYOUT-1, implemented.** `--hit-target` is 48px, Material 3's minimum touch
  target, everywhere (it was 44px). It is an accessibility floor, not part of the
  look, so it is not scoped to the app. All 11 uses are coarse-pointer
  `min-height`s, one `min-width` (the admin rail toggle) or absolutely placed
  `::after` hit areas, so none can widen a 375px page.
- **FORM-7, fixed, with one deliberate deviation.** Section 1's disabled rule
  (`primitives/material3.css`) gives a disabled field `--surface-low`, a `--rule`
  outline and `--ink-3` text, and R5 gives the notched label `--ink-3`. Its
  `opacity: 1` never applied, though: the stock fade in `global.css`
  (`select:disabled`, `input:disabled`, `textarea:disabled`, specificity (0,1,1))
  outranked the app rule, whose scopes sit in `:where()` and leave only
  `:disabled`, (0,1,0). So disabled fields in the app faded to 0.6 on top of
  the quiet colours. (The first draft of this note said the item was "already
  met"; CasaVoga's session caught the specificity.) An opacity-only reset at
  (0,1,1), loaded after `global.css`, now wins. The colours stay at (0,1,0), so a
  feature's own class rule still beats them. `appShellTokens.test.ts` computes
  both specificities from the stylesheets. **Deviation:** Material 3 draws
  disabled content at 38% of on-surface. We keep `--ink-3`, the AA muted text
  colour (4.5:1 or more on paper in both themes): disabled fields here still
  show values people read, and 38% is hard to read in the dark theme.

## Chat on phones (2026-12-22)

From CasaVoga's Material 3 grade (CHAT-1, CHAT-5, CHAT-6, CHAT-8), all in
`global.css`'s chat rules and `chat/ChatInput.tsx`, tokens only:

- On a touch screen (`pointer: coarse`) the composer's in-field icon buttons
  (attach, mic, `/`, `@`) keep their 40px circle and answer to a 48px target, a
  transparent `::after` 4px past each edge; the field's gap grows to 8px there,
  so the targets meet and do not overlap. The voice clip's Remove and the file
  chip's remove reach 48px too. Send and Stop were already 48px.
- Welcome cards are outlined cards: `--app-outline-variant`, `--app-card-radius`,
  a hover and press state layer over the card fill, disabled at 0.38.
- Reaction chips are 32px (M3 chip height).
- The pending voice clip row uses a named class on the surface-container role
  instead of px utility classes.

CHAT-7 and CHAT-9 waited on an owner decision; see the next section.

Test: `styles/__tests__/appShellTokens.test.ts` ("composer touch targets"). The
touch targets' transparent `::after` areas take `--app-shape-full` (they were
`inherit`), which the shape-scale case from the token fixes above requires.

### Owner decisions (2026-12-22): chat layout and chat motion

**CHAT-7, chat layout by width.** On the Material 3 window classes (ADR 1350):
under 840px (compact and medium) the chat opens full screen; at 840px and up
(expanded, large) it opens as a side pane beside the page.

- `chat/lib/chatPaneLayout.ts` holds the rule once: `CHAT_PANE_MIN_WIDTH` (840),
  `CHAT_FULL_SCREEN_QUERY` (`(max-width: 839px)`), `chatLayoutForWidth()` and
  `useChatFullScreen()`. The breakpoint gate (`check-breakpoints.mjs`) adds 840
  and 1200 as the Material 3 window classes, the same edit as ADR 1350 D6.
- The pocket (`ChatPocket`, `.chat-pocket`): under 840 it fills the window from
  the top to the bottom reserve, so the navigation bar and a tutorial offer stay
  reachable; from 840 it is a `--chat-pane-w` (400px) pane at the inline end, full
  height, and the shell gives up that width (`padding-inline-end` on `.app-shell`
  while the pane is open), so the page sits beside it, not under it. It replaces
  the 420px floating card and the 639px bottom sheet.
- The chat page's own panes (the left rail and the Workbench in `ChatSidebar`
  and `TabChatDeck`) overlay the chat full width under 840 (they did under 720)
  and sit beside it from 1200 (amended 2026-12-23, below).
- **Amendment (2026-12-23): the chat column keeps a usable width.** A live
  check at 840px found the thread about 250px wide on the chat page: the 248px
  navigation drawer, the 320px conversations rail (`--leftrail-w`, open by
  default) and the page left it the rest of 840. Material 3's expanded class is
  list-detail, and the detail pane must stay usable (about 360px). So from 840
  to 1199 (expanded) the rail and the Workbench **overlay** the thread as a
  raised drawer (`.leftrail-aside--overlay`, `.workbench-aside--overlay`,
  `--app-elev-3`) instead of docking, the deck's rail starts closed (the chat
  header's rail toggle opens it), picking a conversation closes an overlaid
  rail, and at most one of the two is open (`useMobilePaneArbitration`). At 840
  with the drawer expanded the thread keeps 592px. At 1200 and up (large) both
  dock as before; under 840 nothing changes. `chatPaneLayout.ts` holds the rule:
  `CHAT_DOCKED_PANES_MIN_WIDTH` (1200), `CHAT_OVERLAY_PANES_QUERY`
  (`(max-width: 1199px)`), `CHAT_MIN_COLUMN_WIDTH` (360), `chatPanesForWidth()`
  and `useChatPanesOverlay()`. The pocket (`--chat-pane-w`) is unchanged.
- Focus: opening moves focus into the composer and Esc or Close returns it to
  the launcher, in both layouts. The switch is CSS on the same element, so focus
  inside the chat stays put when the window crosses 840. Full screen covers the
  page, so the page's `<main>` is `inert` while it is open (an `inert` set by
  another owner is left alone); a window shrinking under 840 with focus on the
  page moves focus into the chat. The dialog stays non-modal because the
  navigation bar stays usable.

**CHAT-9, chat motion.** Things appearing in the chat (the pocket, the channel
empty state's glyph and title) use Material 3 emphasized motion:
`--app-dur-emphasized` (400ms, medium4) on `--app-ease-emphasized-decelerate`
(`cubic-bezier(0.05, 0.7, 0.1, 1)`). The mic's recording and live pulse slows to
`--app-dur-pulse` (2s) on the standard curve `--app-ease`; Material 3 has no token
for a loop, so 2s is the owner's value. The three tokens are new in
`tokens.json` and `foundations/tokens.css` beside MOTION-1's `--app-ease` and
`--app-dur-*`, which they reuse rather than repeat. Under `prefers-reduced-motion:
reduce` and under the in-app setting (`:root[data-reduce-motion="reduce"]`) each
of these animations is `none`.

Tests: `chat/__tests__/chatPaneLayout.test.tsx` (839 vs 840 in the script rule
and in the stylesheet, the gate, focus in both layouts and across the switch;
known positive: the old stylesheet is not full screen at 839) and
`styles/__tests__/chatMotion.test.ts` (token values, each animation's duration
and easing from tokens, both reduced-motion paths; known positive: the old
`1.2s ease-in-out` pulse and the old reduce block fail the same checks).
`e2e/viewport.spec.ts` now expects the full-width pocket under 840 and the 400px
pane from 840, and adds 839 and 840 to its widths.

## Small gaps from CasaVoga's Material 3 grade (2026-12-23)

The host items CasaVoga's grade still marked open after the navigation (ADR
1350), chat and role-name (ADR 1352) waves. NAV-5, NAV-6, NAV-8, CHAT-5 and
CHAT-6 were already done by those PRs.

- **STATE-2, disabled at 38%.** A new token, `--app-disabled-opacity` (0.38,
  ADR 1352 second batch), is read by every faded control in the app: the stock
  `button:disabled` and `button.is-disabled` (0.5), disabled ghost buttons
  (0.5), icon buttons (0.5), the accent buttons (0.55), the composer's `/` and
  `@` buttons (0.6), the tab deck's pop-out (0.4), the notification day toggles
  and urgent row (0.4) and the notebook level buttons (0.5). The new rules are
  in `material3-controls.css` §8, app-scoped, at each stock rule's own
  specificity and loaded after it, so a feature's more specific rule still
  wins. Menu items, welcome cards, checkboxes and switches read the token in
  place of their literal 0.38. Left alone: fields (FORM-7 keeps them at full
  opacity with quiet colours), a sign-in provider that is waiting (busy, not
  disabled), the `u-dim-disabled` utility and the read-only team skill chip.
  The public site keeps the stock fades. A brand that wants a lighter fade sets
  the token once. Visible change: disabled buttons in the app are fainter (0.5 →
  0.38). That is what Material 3 asks for.
- **OVL-6, snackbar targets.** The snackbar's action and close draw at 36px in
  the 48px row and answer to a 48px target: a transparent `::after` that reaches
  out by half the shortfall to `--hit-target` on each side, and by nothing where
  the control is already that size. Under 600px both draw at `--hit-target`
  (was 44px). The stock offset that lifts the toast stack above the phone bar
  is `--app-mobile-nav-block-size` + `--space-1` (was a literal 68px; same value).
- **OVL-7, dialog anatomy.** `<Modal>` takes three optional props: `headline`
  (an `<h2>` at headline-small), `supportingText` (body-medium, and the dialog's
  description when `describedBy` is not given) and `actions` (an end-aligned
  row with 24px above it). Each renders only when passed; the accessible name
  stays `label`. No existing caller changes.
- **PROJ-6, tab scrolling by window class.** The tab row scrolls instead of
  wrapping under 840px (compact and medium), not under 760px. From 600px the
  rail takes 80px, so the content is no wider than the old phone range.
- **MOTION-3, old motion tokens.** In the app scope `--ease-enter` follows
  `--app-ease-emphasized-decelerate`, `--dur-enter` follows
  `--app-dur-emphasized` (380 → 400ms) and `--dur-ui` follows `--app-dur-short`
  (150ms either way), set beside MOTION-1's `--ease-standard` alias. Every rule
  that reads them moves without a rename. `--ease-stamp` (the completion press),
  `--ease-reveal` and `--dur-micro` have no Material 3 counterpart and stay. The
  public site keeps its values on `:root`.
- **CHAT-8, the rest.** The composer's four 11px `u-fs-11` uses (attach and
  recorder errors, the voice menu's hints) take `.chatinput-meta`, M3
  label-small, which also follows the font-scale pref. Same size at the stock
  scale.
- **NAV-7.** See the ADR 1350 D4 correction (one indicator role everywhere).

Not done, and why:

- **ICON-1, a 24px default icon.** The 131 `ui/icons` components default to
  16px (85) or 14px (42), and about 1,650 call sites pass a size (14 and 13
  most often). Raising
  the default would enlarge every unsized icon in every adopter, inside dense
  rows, chips and text, where Material 3 itself uses 18 or 20. The places
  Material 3 fixes at 24 (navigation) are 24 since ADR 1350. A per-component
  pass (icon buttons, list leading icons, top app bar) is the safe route.
- **LAYOUT-4, the 6px and 10px half steps.** `--space-1-5` and `--space-2-5`
  have about 500 uses. Changing their values would move every adopter's
  spacing; removing them is a migration of its own. Material 3 component specs
  use 2dp steps inside components, so the half steps do not break the 4dp
  layout grid. Left as is.

Tests: `appShellTokens.test.ts`, "Material 3 small gaps (ADR 1267)" (OVL-6,
PROJ-6, STATE-2, MOTION-3, CHAT-8; witnessed red by moving the tab query back to
759px and by dropping a selector from the disabled list), the ADR 1350 nav case
(NAV-7) and `ui/__tests__/ui.test.tsx` (OVL-7: the three slots in order, the
description, an explicit `describedBy` winning, and none of them by default).
