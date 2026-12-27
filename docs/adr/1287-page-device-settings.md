# ADR 1287 — Per-device page settings (Campaign Studio PAG-04)

Status: implemented

## Context

Campaign Studio requirement PAG-04, "Separate desktop, tablet and mobile settings",
asks for per-device overrides for layout, spacing, order, size and visibility. They
must reach the page model, the editor, the public renderer and the prerender. Its
acceptance test is a mobile-only change: it must show on mobile and leave desktop
and tablet as they were.

What existed before this ADR:

- **Editor preview only.** The page editor's preview had a Desktop / Tablet / Mobile
  switch (`CmsPage.tsx`, 834 and 390 pixel frames), but it only narrowed the preview.
- **No device field.** No section stored anything per device.
- **Silent drop on save.** `buildSectionData` rebuilds a section's `data` from known
  keys, so any per-device value the client sent was dropped without an error.
- **Two renderers.** The SPA renderer (`SectionRenderer.tsx`) and the server
  prerender (`publishing/sectionHtml.ts`, ADR 0384) share no code. The custom-domain
  stylesheet (`site-runtime/site.css`, ADR 1030) styles the prerender through
  `data-owp-*` hooks.

## Decision

### D1. One closed field, `data.responsive`, on the base layer

`responsive` maps a device (`desktop`, `tablet`, `mobile`) to these settings:

| Setting | Values | Effect |
|---|---|---|
| `hidden` | `true` | The section is not shown on that screen. |
| `order` | integer 1–20 | The section's position on that screen. Positioned sections come first; the rest follow in page order. |
| `spacing` | `none`, `compact`, `roomy` | Padding above and below. |
| `align` | `start`, `center`, `end` | Text alignment. |
| `size` | `smaller`, `larger` | The section is scaled to 0.9× or 1.12× (CSS `zoom`). |
| `oneColumn` | `true` | Every grid in the section becomes one column. |

How the field is cleaned and stored:

- **Closed values.** Anything outside the closed sets is dropped, never guessed, as
  with every presentation option (ADR 0920). That includes an unknown device or key,
  `hidden: 'yes'` and an order of 21. A device left with no settings is removed, and
  so is `responsive` when no device remains. A section that sets nothing therefore
  stores nothing, and its markup is unchanged.
- **Base layer only.** Like `motion` (ADR 1029), the field lives only on the base
  layer. A locale overlay never carries it and it never moves a translation digest.
- **Never on `fields`.** A `fields` section's keys are the author's own, so
  `responsive` there stays content.

### D2. One module, two copies, pinned equal

`features/cms/sectionDevices.ts` exists on both sides:
`frontend/react/src/features/cms/` and `backend/typescript/src/features/cms/`. It
holds the cleaning, the attribute mapping and the CSS generator.

- **Why two copies.** The renderers cannot share code (ADR 0384), and the frontend
  does not import backend source.
- **What pins them.** `test/adr0384-section-html.test.ts` imports both copies. It
  fails when they clean an input differently, map it to different attributes,
  declare different media queries or generate different CSS.

### D3. Attributes on the section root, one generated CSS block

A setting becomes an attribute on the section's root element:

- `data-owp-hide="mobile tablet"`
- `data-owp-pad-m="compact"`, `data-owp-align-t="center"`, `data-owp-size-d="larger"`,
  `data-owp-cols-m="one"`
- `data-owp-order-m="2"`

Both renderers stamp the same attributes:

- **SPA renderer:** `SectionAnchor`, which already stamps the heat-map section id.
  It covers sections drawn by their own component through `useSectionAnchor()`.
- **Prerender:** `withSectionHooks`.

When any section is positioned on a screen, the sections' container gets
`data-owp-ordered` and becomes a flex column, so `order` can move them:

- prerender: `<main data-owp-ordered="">`
- SPA: a wrapping `<div data-owp-ordered>`

A page that positions nothing keeps its exact markup.

The CSS comes from one generator, `deviceCss()`:

- **Where it lives.** The block sits verbatim, between generated markers, in both
  `styles/global.css` and `site-runtime/site.css`. The parity test fails when either
  stylesheet's block differs from the generator or appears twice.
- **Media queries.** Mobile is up to 599 px, tablet 600–1023 px, desktop 1024 px and
  up. These are in the governed breakpoint vocabulary (`check-breakpoints`). The
  editor's preview frames (390 and 834 px) fall inside mobile and tablet. Because the
  preview is an iframe, the media queries respond to the frame's width, so the
  preview shows the real per-device result.
- **Why inline styles were rejected.** A media query cannot be written as an inline
  style. A `<style>` block per section would need a nonce on every custom-domain page
  (CSP). It would also put author-controlled text into a stylesheet, which the closed
  attribute values avoid.

### D4. The editor edits one screen at a time

`DeviceSettingsField` sits under the motion field in every section editor except
`fields`:

- **Which screen.** It starts on the screen the preview shows (`PreviewDeviceContext`,
  provided by `CmsPage`) and follows the preview when it switches. The author can
  pick another screen with its radio group.
- **Scope of a change.** A change writes only that screen's settings, so "hide on
  mobile" leaves desktop and tablet untouched.
- **What it tells the author:**
  - which screens differ;
  - how positions work;
  - a warning when a section is hidden on every screen, because no visitor would
    see it.

In the editing canvas, a hidden section stays on screen, dimmed to 40% opacity
(`data-owp-show-hidden` on each canvas item), so it can still be selected while
previewing the screen it is hidden on. Positions apply in the public preview and on
the published page. The editing canvas keeps page order, so drag-to-reorder still
edits the page order.

## Alternatives weighed

- **A full per-device copy of each section's data.** It could differ in anything,
  copy included. But it doubles what translators and reviewers must check, and lets
  the two drift silently. The requirement asks for layout, spacing, order, size and
  visibility, which are presentation, not content.
- **Free-form values (pixel spacing, any scale).** These would need a CSS sanitiser on
  the public page and break the closed-world rule that keeps presentation safe.
- **Container queries instead of media queries.** These would key on the section's
  width, not the screen. "Mobile" would then mean something different inside a
  narrow column, and the editor's preview frames would no longer match a real phone.

## Limits (honest)

- **`size` uses CSS `zoom`.** All current engines support it (Firefox since 126). An
  older Firefox shows the section at its normal size, so the setting degrades to no
  change and nothing breaks.
- **`oneColumn` covers CSS grid only.** It overrides `grid-template-columns` inside
  the section. A layout built with flex rows, or with fixed inline widths, is not
  stacked by it.
- **Positions are capped at 20.** Unpositioned sections follow at order 21 in page
  order.
- **Screen readers follow the source order.** `order` moves sections visually only,
  so on a screen where a section is moved, a screen reader and keyboard focus still
  follow page order. The hint in the editor names "positioned sections come first".
  For a large reorder, the author should change the page order itself.
- **A 1-pixel gap.** A viewport between 1023 and 1024 CSS pixels wide (only possible
  with fractional zoom) matches no device and shows the page's own look.
- **Not run on this machine:** backend `tsc`, the frontend build and `npm run ci`.
  This Mac runs no heavy openwop-app jobs; they are asked of the build machine.

## Implementation record

| Part | Where | Test |
|---|---|---|
| Field, cleaning, attributes, CSS generator | `features/cms/sectionDevices.ts` (both copies) | `adr0384-section-html.test.ts` (parity), `cms-section-validation.test.ts` |
| Kept on save, base layer only | `cmsService.ts` `buildSectionData` | `cms-section-validation.test.ts` |
| Prerender attributes, reorderable `<main>` | `publishing/sectionHtml.ts` | `adr0384-section-html.test.ts` |
| SPA attributes, reorderable container | `sectionAnchor.tsx`, `SectionRenderer.tsx` | `SectionRenderer.sectionStyles.test.tsx` |
| CSS in both stylesheets | `styles/global.css`, `site-runtime/site.css` | `adr0384-section-html.test.ts` |
| Editor field, previewed screen, dimmed hidden sections | `DeviceSettingsField.tsx`, `SectionsEditor.tsx`, `CmsPage.tsx`, `CmsCanvas.tsx` | `SectionRenderer.sectionStyles.test.tsx` |

### Verification (MacBook-Pro-4, 2026-12-21)

- **Related tests:** 121 backend files (1,088 tests: every CMS, section, prerender,
  publishing, site, heat-map and translation file) and 139 frontend files (1,048
  tests: `features/cms`, `features/site`, `site-runtime`) pass.
- **Static checks:** ESLint, `check-i18n`, `check-css-tokens`,
  `check-tsx-color-literals`, `check-breakpoints`, `check-classnames` and
  `check-aria-prohibited` are clean.
- **Deliberate breaks:** each of 22 went red, 10 backend and 12 frontend:
  - **Save:** the save drops `responsive`; an order of 99 is kept; an unknown spacing
    is kept; an overlay carries its own settings.
  - **Prerender:** stamps no attributes; omits the reorderable `<main>`; reads a
    `fields` section's key as settings.
  - **Parity:** the server copy's CSS drifts; the mobile media query drifts;
    `site.css` is hand-edited.
  - **SPA renderer:** the anchor drops the attributes, on a plain root and on a root
    drawn by its own component; the container is never, or always, reorderable;
    `fields` is read as settings.
  - **Editor field:** ignores the preview; keeps an earlier pick after the preview
    switches; writes to desktop; leaves an empty `responsive`; warns when any one
    screen hides the section.
  - **Page and canvas:** the page provides no screen; canvas items lose
    `data-owp-show-hidden`.
- **Two breaks first stayed green.** Each was a test gap, now closed:
  - The overlay case used `{ hidden: false }`, which cleans to nothing, so it now uses
    real settings.
  - The own-component case used `gallery`, whose root is a plain element, so it now
    uses `statusTable`, which spreads `useSectionAnchor()`.

