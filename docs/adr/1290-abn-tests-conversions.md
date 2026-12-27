# ADR 1290 — A/B/n tests, one-change variants and offer conversions (Campaign Studio EXP-02)

Status: implemented

## Context

Campaign Studio requirement EXP-02, "A/B and A/B/n on page, section, headline, form
and offer", was graded with this gap: "Page forms, buttons and orders must record
conversions with the visitor key; add more than two versions in the new form and
section, headline, form and offer tests."

What `main` already had when this ADR started (measured, not assumed):

- **More than two arms already worked everywhere except the form.** The experiment
  engine takes 2–8 arms (`host/experiments/decide.ts` `MAX_ARMS`), CMS pages take up
  to 6 (`pageExperimentsService.ts` `MAX.variants`), funnel steps up to 4, and the
  design is set to `abn` once there are more than two. Only the new Experiments
  create form fixed the count at two
  (`arms: [{ key: 'control', … }, { key: 'b', … }]`).
- **Forms, the main button and paid orders already carry the visitor key** on page
  tests:
  - A public form submission records `form.submitted` with its `sessionKey`.
  - The page's primary button sends `cta.clicked` with the test's stamp.
  - A storefront or funnel checkout sends `visitorKey`, and the paid order records
    `commerce.order.paid` with it.
  - `tallyExperiment` joins each to the visitor's first stamped exposure.
- **Funnel step tests did not count orders.** A step test converts on a stamped
  `funnel.step_completed`. Buying on an offer step emits none, so an offer step's
  test could never show a conversion for the thing it exists to sell.
- **A variant was always a whole page:** a saved page version for a page test, or a
  whole other page for a funnel step. Testing one headline meant hand-building a
  full page version that differed from the live page in that one place, and nothing
  checked that it differed only there.

## Decision

### D1 — The create form takes several variants

The form lists one picker per variant (B, C, D…), up to the surface's cap less the
control: 5 for a page, 3 for a funnel step. Traffic splits evenly in whole percents,
with A taking the remainder so the total is 100 (A/B stays 50/50; A/B/C is 34/33/33).
A version already used by one variant is not offered to another, and the draft
cannot be created with an empty or repeated variant. Weights stay editable where
they already were; this form does not add a weight editor.

### D2 — A one-change version: the live page with one section changed

`POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/one-change-versions`
`{ sectionId, fields }` stores the page's live content with one section's fields
changed, as a page version with a new origin, `'variant'`, and
`variantOf: { baseVersion, sectionId, fields }`.

- **The base is what the public page serves now:** the page's own content while it
  is published. It is not the last snapshot, because a live edit with the approval
  gate off changes the served content without a snapshot (the same reading
  `publishingService` uses for `layoutVersion`). An unpublished page is a typed 409
  (`not_published`).
- **Closed world.** Only fields the section already has may change, each to a value
  of the same kind (text stays text, a number stays a number). An object field, a
  new field or an unchanged version is a typed 400 naming the field. A shared
  section is refused: it is changed where it is shared. The result goes through
  `validateSections` like any page write, and section ids are kept, so heat maps
  and section metrics line up across arms.
- **This covers section, headline, form and offer tests** without a new test kind.
  A headline is a field of a hero. A form section names its form, and an offer or
  product section names its product, as fields. The variant changes that field,
  and the page experiment does the rest.
- **Publish rights.** The route needs `host:members:manage`, the tier that
  publishes a page, because an arm serves the version to the public once a test
  starts. A translator grant is refused, as for every experiment write.
- **Gated like a submission.** `assertVariantSnapshotReviewed` treats `'variant'`
  as it treats `'submit'`. Where the approval gate is in force, a one-change version
  cannot be an arm (409 `unreviewed_variant`, with its own message): the change
  never went through review. Where it is not in force, the person who could
  publish the change can also test it.
- **It is not page history.**
  - The version cap (50) counts and evicts only history, so a run of publishes
    never deletes a version a running test serves.
  - One-change versions have their own limit, 20 per page. Past it, the oldest not
    used by a draft or running test are deleted, and if every one is in use, the
    request is refused.
  - The publish snapshot's dedupe skips them, so a publish never promotes a test
    version to `'publish'`.
  - Campaign variant sets, which find a page version by its number, skip them.
  - The editor's history hides them.
  - Pickers name them by what they change ("Version 3, one change: heading").

### D3 — An offer step converts by being paid for

A funnel step test counts a visitor as converted when they completed the step, as
before, **or** when a paid order placed from that step carries their visitor key and
was paid after their first stamped view. "Paid" is the set funnel revenue already
uses: money received (`paid`, `fulfilled`, `refunding`, `partially_refunded`). A
pending (demo or abandoned) order counts nothing. An order with no visitor key (no
consent) counts nothing, and neither does an order from a visitor the test never
showed the step. Both readers use the same rule: the legacy step results and the
engine surface the Experiments page reads.

## Alternatives weighed

- **New test kinds for section, form and offer** (`cms.section`, `form`,
  `funnel.offer` surfaces). Each would need its own assignment at render time, its
  own serve path and its own promotion. A one-change page version reaches the same
  four tests through the page surface that already serves, attributes and promotes.
  Rejected for now; it stays open if a section must be tested across every page that
  shows it.
- **A headline-only variant field on the experiment** (an override applied at
  serve time). Rejected: the served content would exist only as a merge at request
  time, which promotion, the snapshot review gate and the heat layout version all
  read from a stored version.
- **Basing the variant on the last published snapshot.** Rejected: with live edits
  allowed, that snapshot can differ from what control serves, so the test would
  measure more than the one change.
- **Letting Editors make one-change versions.** Rejected: an Editor cannot publish
  a page, and an arm is publishing to part of the audience.
- **Emitting `funnel.step_completed` from commerce when an order is paid.**
  Rejected: commerce would write funnel analytics, and the step report would count
  the same visitor twice where a step also completes.

## Limits

- **No weight editor in the new form:** the split is even. The older page panel and
  the draft API still take weights.
- **Funnel step variants are still whole pages.** A one-change version is a page
  version, so it applies to page tests. A funnel step that shows a CMS page can test
  that page's one change through a page test on it.
- **Booleans and lists are not editable in the one-change editor** (text and
  numbers only). The API takes booleans; lists and objects are refused.
- **An order paid without a stamped view** (for example from a link straight to
  checkout) counts for no arm, by design.

## Implementation record

| Part | Where | Test |
|---|---|---|
| D2 version kind, cap exclusion, own limit, dedupe skip | `cms/cmsService.ts` `captureOneChangeVersion`, `capPageVersions`, `snapshotPage` | `cms-page-experiments.test.ts` "EXP-02" (4 cases) |
| D2 service, closed-world rules, gate | `cms/pageExperimentsService.ts` `createOneChangeVersion`, `assertVariantSnapshotReviewed` | same |
| D2 route, publish rights | `cms/pageExperimentsRoutes.ts` | same; `adr1185-iso10-cross-tenant-routes.test.ts` "cms one-change version" |
| D2 variant sets skip test versions | `campaign-orchestration/variants/variantSetService.ts` | not witnessed (see below) |
| D2 editor history hides them | `frontend/…/cms/CmsPage.tsx` | `CmsPage.test.tsx` "ADR 1290" |
| D1 form, D2 editor | `frontend/…/experiments/ExperimentsPage.tsx`, `OneChangeVersion.tsx` | `experimentsCreate.test.tsx` "ADR 1290" (3 cases) |
| D3 paid offer orders | `funnels/funnelStats.ts` `stepOrdersOf`, `stepExperimentUnits`; `funnels/experimentSurface.ts` | `adr0949-p1b-funnel-experiments.test.ts` "ADR 1290" |

### Verification (MacBook-Pro-4, 2026-12-22)

- **Related tests:**
  - 134 backend files pass: experiments, page tests, CMS, funnels, variants,
    publishing and versions (1,372 tests, 18 skipped).
  - All experiments frontend tests pass, plus the CMS editor test.
  - The cross-tenant route test (`adr1185-iso10-cross-tenant-routes.test.ts`, 171
    tests) passes with its new row.
- **Static checks:** ESLint, `check-i18n`, `check-css-tokens`,
  `check-tsx-color-literals`, `check-classnames`, `check-aria-prohibited`,
  `check-breakpoints` and `gen-feature-deps --check` are clean.
- **Deliberate breaks:** all 18 backend and 13 frontend breaks went red. Each was
  run on a committed tree and restored.
  - **Backend:** the published-page check; a new field, a change of kind or no
    change accepted; Editors allowed; the gate not treating the kind as unreviewed;
    the publish dedupe taking it; the limit evicting a used version or not
    applying; the history cap counting it; the changed section losing its id; the
    summary dropping `variantOf`; and, for funnel conversions, an unpaid order, an
    order before the view, another step's order, a visitor the test never showed
    the step, and each of the two readers ignoring orders.
  - **Three breaks first stayed green.** The unknown-field and empty-variant checks
    were each backed by a second check that refused the same input. The history-cap
    exclusion had no test publishing past 50 versions. Each now has a case and goes
    red.
- **Not witnessed:**
  - Campaign variant sets skipping a test version that shares a page version's
    number: no test builds a variant set on a page with such a version.
  - The refusal of a shared section on the server; the editor's filter is
    witnessed.
  - The translator-grant refusal on the new route; it is the shared
    `denyIfTranslator` every experiment write uses.
- **Not run here:** backend `tsc`, the frontend build and `npm run ci`.
