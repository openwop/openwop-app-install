# ADR 1352 — Material 3 role names: type roles, tertiary, elevation 4 and 5

Status: implemented

Date: 2026-12-22

Related: ADR 1267 (the Material 3 look and its wave 2 tokens), ADR 1107 D4 (the
`--app-*` aliases), ADR 0396 P2 (the font-scale pref). Reported by CasaVoga's
Material 3 grade (its ADR CV-0292, items TYPE-3, COLOR-1/2 and the checkbox label).

## Context

ADR 1267 wave 2 named shape, elevation 0–3, state layers, surfaces and a few type
values, but not:

- **the 15 Material 3 type roles** (display, headline, title, body and label, each
  large, medium and small, with a size and a line height). The shared scale
  (`--text-display` … `--text-eyebrow`) is seven steps named by use, two of which
  (18px and 13px) are not on the M3 scale;
- **the tertiary colour role** (tertiary, on-tertiary, tertiary-container,
  on-tertiary-container);
- **elevation levels 4 and 5.**

So adopters invented stand-ins: CasaVoga ships `--cv-<role>` / `--cv-<role>-line`,
`--cv-tertiary*` and `--cv-elev-4/5`. Each adopter that does the same picks other
names, and a later upstream component wave could not read any of them.

Separately, `<CheckboxField>` sized its label with the `u-fs-13` utility, 13px,
which is off the M3 scale.

## Decision

**D1. Type roles.** Thirty tokens on `:root` in `foundations/tokens.css`, mirrored in
`tokens.json`: `--app-<role>-<size>` and `--app-<role>-<size>-line` for role in
display, headline, title, body, label and size in large, medium, small, at M3's
stock values:

| Role | large | medium | small |
|---|---|---|---|
| display | 57/64 | 45/52 | 36/44 |
| headline | 32/40 | 28/36 | 24/32 |
| title | 22/28 | 16/24 | 14/20 |
| body | 16/24 | 14/20 | 12/16 |
| label | 14/20 | 12/16 | 11/16 |

Each is written `calc(<px> * var(--font-scale, 1))`, the form ADR 1107 documents, so
it follows the font-scale pref with no copy in the `[data-font-scale]` block. Weight
and tracking stay on the existing `--app-weight-*` / `--app-tracking-label` tokens:
the brand's faces decide those, and M3's Roboto values would not carry over.

**D2. The shared scale is mapped, not moved.** Where a step already has an M3 size,
the step and the role resolve to the same value: `--text-display` 28 =
headline-medium, `--text-title` 22 = title-large, `--text-lg` 16 = title-medium and
body-large, `--text-body` 14 = body-medium and label-large, `--text-eyebrow` 11 =
label-small. `--text-subtitle` 18 and `--text-sm` 13 have no role and stay. No
`--text-*` or `--app-text-*` value changes, and no stock rule is re-pointed at a role.

The roles are leaf values, not `var(--text-*)` pointers. A pointer would carry a
brand's `--text-*` change into the role, but it would also make the natural adopter
move, `--app-text-title: var(--app-headline-small)`, a cycle the moment a role
pointed back at the scale. Leaf values cannot cycle.

**D3. Tertiary.** `--app-tertiary` (`--ink-2`), `--app-on-tertiary` (`--paper`),
`--app-tertiary-container` (`--ink` 12% over `--paper`) and
`--app-on-tertiary-container` (`--ink`). Neutral on purpose: the stock palette has no
third hue to offer, and a brand that wants one sets the four tokens. They derive from
the palette, so the dark theme swaps them with no per-theme copy, as the wave 2
surfaces do. The text pairs, and the role on paper, measure at least 4.5:1 in both
themes (tested).

**D4. Elevation 4 and 5.** `--app-elev-4` (`0 2px 3px` key, `0 6px 10px 4px`
ambient) and `--app-elev-5` (`0 4px 4px`, `0 8px 12px 6px`), M3's values in the
same two-layer form as levels 1–3, from `--ink-shadow`, so they follow the dark
theme's stronger shadow.

**D5. The checkbox label reads body-medium.** M3 gives a selection control's label
text the body-medium role (14/20; Angular Material's M3 checkbox tokens read
`body-medium` for the label text). `<CheckboxField>` drops `u-fs-13`, and
`label.field-check-label` in `global.css` sets `font-size: var(--app-body-medium)`
and `line-height: var(--app-body-medium-line)`.

## What changes on screen

Only D5: every `<CheckboxField>` label in every app grows from 13px to 14px, with a
20px line. Its weight, colour and face are unchanged. That is the point of the fix.
D1–D4 add names nothing in the stock app reads.

## Adopter contract

To drop a stand-in, rename it; the values are M3's, so a brand that used M3's stock
numbers deletes its own copy:

- `--cv-<role>` → `--app-<role>`, `--cv-<role>-line` → `--app-<role>-line`.
  A brand that pointed the shared scale at its stand-ins keeps doing so with the new
  names (`--app-text-body: var(--app-body-medium)`).
- `--cv-tertiary`, `--cv-on-tertiary`, `--cv-tertiary-container`,
  `--cv-on-tertiary-container` → set `--app-tertiary` … on `:root` (and on the dark
  theme's selectors when the brand's hue needs dark values), then read the
  `--app-*` names.
- `--cv-elev-4` / `--cv-elev-5` → `--app-elev-4` / `--app-elev-5`. A brand that
  sets `--ink-shadow` gets its opacity in all five levels.
- A brand that overrode the checkbox label size sets it on
  `label.field-check-label`, or moves `--app-body-medium`.

## Alternatives weighed

- **Re-point `--app-text-*` at the roles.** Would let a brand move the whole app by
  role, but `--app-text-*` falls back to the shared `--text-*` (ADR 1107 D4), and a
  brand that sets `--text-*` to move app and public site together would stop moving
  the app. Rejected; a brand can re-point in its own CSS.
- **Use `title-small` or `label-large` for the checkbox label.** Both are 14/20.
  M3 implementations take body-medium for a selection control's label text, which
  also matches the role of the text (a sentence of content, RFCW-UX-7), not a
  component caption.
- **A coloured stock tertiary.** Would pick a hue for every adopter. Rejected.

## Tests

`src/styles/__tests__/appShellTokens.test.ts`, "Material 3 role names (ADR 1352)":
the 30 type tokens at M3 values and their font-scale form, the font-scale pref, the
mapped steps equal and every stock step unchanged, tertiary contrast in light and
dark, elevation 1–5 ambient blurs in order, every new name present in `tokens.json`
with the same value (and `check-dtcg-parity` passing), and the checkbox label rule.
Each case has a known-positive or a witnessed sabotage, listed in the file's header.

## Second batch (2026-12-23): error container, inverse, dim and bright, disabled

CasaVoga's Material 3 grade (COLOR-2, STATE-2) listed the roles this ADR still
left out. Eight more tokens on `:root` in `foundations/tokens.css`, mirrored in
`tokens.json`:

| Token | Stock value | For |
|---|---|---|
| `--app-error-container` · `--app-on-error-container` | `--color-danger` 14% over `--paper` · `--color-danger-text` 60% over `--ink` | refusals and error banners as a tonal fill |
| `--app-inverse-surface` · `--app-inverse-on-surface` | `--ink` · `--paper` | snackbars and plain tooltips |
| `--app-inverse-primary` | `--clay` 45% over `--paper` | the snackbar action |
| `--app-surface-dim` · `--app-surface-bright` | `--ink` 12% over `--paper` · `--paper`; dark: `--paper` · `--ink` 12% over `--paper` | the darkest and brightest surface steps |
| `--app-disabled-opacity` | `0.38` | disabled content (ADR 1267 "Small gaps") |

- The inverse values are what the snackbar and tooltip rules already drew, so
  moving `material3-overlays.css` onto them changes nothing on a stock install.
  A brand now sets the inverse colours once instead of overriding six rules.
- Dim and bright swap order in the dark theme (dim is the darker step in both),
  so both dark blocks set them again, as `--app-scrim` does. A brand that sets
  them on `:root` sets the dark selectors too.
- Every text pair is at least 4.5:1 in light and dark (tested): on-error-container
  on error-container, inverse-on-surface and inverse-primary on inverse-surface.
- Not added: `--app-error` / `--app-on-error` (the error role is
  `--color-danger-text` already), secondary, and surface-container-lowest.
  `THEME_TOKEN_ROLES` in `features/ui-plugins/pluginTheme.ts` is a fixed list
  sent to plugins and is not widened here.

Tests: `appShellTokens.test.ts`, "second batch (COLOR-2)": the pairs in both
themes, dim below bright in both (known positive: the light formulas alone put
dim above bright in dark), the system-dark block equal to the forced-dark one,
`tokens.json` in step, and the snackbar and tooltip rules reading only the
inverse roles.
