# ADR 1353 — Shared table: row headers, header alignment, fields in cells

Status: implemented

Date: 2026-12-22

Related: ADR 1267 (the Material 3 look; `material3-surfaces.css` §4 tables), ADR
1352 (Material 3 role names). Reported by CasaVoga, whose table modifiers
`cv-dt--rowhead`, `cv-dt--num` and `cv-dt--fields` (its PRs #1738 and #1739) work
around the three gaps below.

## Context

`<DataTable>` and hand-built `.data-table` markup had three gaps:

1. **Row headers.** `rowHeader` columns render `<th scope="row">`, but the stock
   rules and the Material 3 layer styled `tbody td` only. A row header kept the
   browser's bold, centred heading with no cell padding and no row rule, in both
   densities and in the stacked phone cards.
2. **Header alignment.** `.data-table thead th { text-align: start }` weighs
   (0,1,2); `.data-col--right` and `.data-col--center` weigh (0,1,0). So every
   `align: 'right' | 'center'` column (87 such declarations in the tree) had a start-aligned heading
   over end-aligned or centred figures. Sortable headers looked right only because
   the sort button is flex-justified.
3. **Fields in cells.** Fields are `width: 100%`, which an auto-sized column can
   squeeze to almost nothing when the table scrolls sideways. Adopters that added
   their own fill rule then had to undo it for checkboxes.

## Decision

All in `global.css` (stock) and `primitives/material3-surfaces.css` (app scope).
Tokens only; logical properties only, so RTL mirrors.

**D1. A body `<th>` is a body cell.** Each body-cell rule's subject becomes
`:is(td, th:where([scope="row"], :not([scope])))`: the default and compact
padding, the row rule (and none on the last row), the colour, the vertical
alignment, the app's row height, and the phone-card layout and label. `:is()` takes
its heaviest argument, `td`, so the rules keep their old (0,1,2) weight and no
feature override changes. A row header adds only the emphasis weight
(`--weight-emphasis` stock, `--app-weight-label` in the app: both 500, not the
browser's 700) and starts its text. A `scope="col"` heading inside a body (a group
heading) is left alone. On a phone, a stock `.table--stack` row header is the same
flex row as a body cell, its column label beside its value.

**D2. Alignment carries no weight.** `text-align: start` moves off
`.data-table thead th` into `:where(.data-table thead th, .data-table tbody th)`,
(0,0,0). It still beats the browser's centred `th`, and `.data-col--right` /
`--center` now win on header and row-header cells. With `stackHeaders`, a wrapped
sort-button title follows its column's alignment too.

**D3. Fields fill the cell at a reading width.**
`:where(.data-table :is(td, th)) :is(input, select, textarea):where(:not([type=checkbox], [type=radio], [type=range], [type=color], [type=file], button types, [type=hidden]))`
sets `inline-size: 100%` and `min-inline-size: 12ch`. Its weight is (0,0,1), so any
class rule on a field still wins, and the selector never matches a checkbox or
radio, which keep the selection layer's M3 sizes (18px and 20px). Invalid fields
already draw their own error outline (ADR 1267 D3), so no table rule is added for
them.

## What changes on screen, in every app

- Columns declared `align: 'right'` or `'center'` get headings aligned with their
  figures (the fix itself).
- Row-header cells (about a dozen `<DataTable>` pages, and hand-built
  `scope="row"` tables such as the BOM preview and the bundle compare table, when
  they use `.data-table`) gain the body padding and row rule, start-align, and drop
  from bold to medium weight.
- A bare text field, select or textarea in a table cell no longer shrinks below 12
  characters; the table scrolls instead. Fields with their own width class are
  unchanged.

## Adopter contract

Drop `cv-dt--rowhead` (D1), the `thead th.data-col--right { text-align: end }` half
of `cv-dt--num` (D2), and the fill and checkbox halves of `cv-dt--fields` (D3). Kept
by the adopter, because upstream has no rule for them: the `nowrap` on figure cells,
the footer-row padding (`cv-dt--foot`), and an extra outline on refused fields.

## Tests

`src/ui/__tests__/DataTable.test.tsx`, "DataTable stylesheet (ADR 1353)": a cascade
model (selector matching and specificity, computed here because jsdom's engine
misreads these selector forms) over the real sheets in `index.css` order, on
markup rendered by `<DataTable>`. It checks right and centred headers in stock and
app scope, a known-positive that reproduces the old bug, row headers against the
body cells beside them in both densities and the phone layout, a body `scope="col"`
left alone, and fields, checkboxes, radios, a classed field and a field outside a
table. Witnessed red by sabotage: restoring the weighted `text-align: start`, a bare
`tbody td` in either sheet, the compact rule, the checkbox exclusion, and the phone
row-header rule.
