# ADR 1322 — Form analysis, visit paths, funnel splits and page questions (Campaign Studio BEH-06, BEH-13, BEH-15, ANL-04)

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: BEH-06 (R2), BEH-13 (R2), BEH-15 (R2), ANL-04 (R1).
Owners: `features/analytics` (P1, P2, P4), `features/funnels` (P3). Pages: FormAnalysis, OnSite
and the journey view (design is direction only).

## Context

Measured on `origin/main` at `f3d6e28813`.

| Need | What exists (reused) | Missing |
|---|---|---|
| Know where a form loses people | `form.submitted` server event (`analyticsService.ts:101`), written by `recordFormConversion` (`forms/formConversion.ts`) | Nothing before submit |
| Two public form renderers | `PublicFormRenderer.tsx` (app pages) and `siteForm.ts:200` `<form data-owp-form>` with `data-owp-field` boxes (site pages) | A public form id on either |
| Consent-gated aggregate lane | `POST …/public-analytics/:orgId/heat` (`analytics/routes.ts:194`), `parseHeatBatch` (`heatIngest.ts`), `startHeatCapture` (`site/heatCapture.ts:94`), run by both page runtimes | Form events |
| Fields marked sensitive | `FormField.sensitivity` → `data-owx-sensitivity` | Nothing; honoured here |
| Visits | `analytics:event` rows with `sessionKey`; 30-minute visit gap (`VISIT_GAP_MS`, `analyticsService.ts`) and the visit-source rule in `pageBreakdown` (`:992`) | A path fold |
| Funnel steps | `funnels:stat` (`funnels/funnelStats.ts:104`), `emitStepEvent` (`funnels/routes.ts:93`) with `utm`, `typicalStepTime` (`:81`) | Device and source; an end-to-end test |
| Asking a question | `features/forms` (fields, consent text, quarantine, erasure, submissions with a bounded `context`, `formsService.ts:217`) | Page placement (FRM-10); answers beside the map |

ANL-04's time and revenue by step are done (`timeBuckets`, `revenueByCurrency`). Only the
splits and the end-to-end test remain.

## Decision

### D1 — form analysis is counts and timing, never content (BEH-06)

**Capture.** `site/formCapture.ts` is started by `startHeatCapture`, so it inherits its consent
decision, config read and stop. It uses delegated `focusin`, `focusout`, `input` and `submit`
listeners. It reads the field key, the clock, the event's `inputType` and `aria-invalid`. It
**never reads `value`, `data`, `checked`, `selectedOptions` or a label.** Both renderers put the
form's id on the form as `data-owx-form`; that id is already public at `/f/:formId`.

**Events** in the existing heat batch, one per form at page end:

```
{ type: 'form', formId, outcome: 'started' | 'submitted' | 'left',
  lastField?: key, fields: [{ key, ms, returns, deletes, errors }] }
```

`ms` is focused time, capped at 5 minutes. `returns` counts later visits to the field.
`deletes` counts edits whose `inputType` starts with `delete`. `errors` counts times the field
became invalid. `lastField` is sent only with `left`.

**Server.** The batch parser is closed: an unknown key is a typed 400. The server loads the
form with `getForm` (`formsService.ts:664`) and drops any key that is not a field of that form,
and every field that has a `sensitivity`. A caller therefore cannot store a string it chose.

**Store: `analytics:form-daily`.** One row per tenant, org, form, device and UTC day: `views`,
`started`, `submitted`, and per field `reached`, `timeBuckets` (the `STEP_TIME_BUCKETS_S`
edges), `returns`, `deletes`, `errors`, `leftAt`. Schema `additionalProperties: false`, no
visitor field, age-out at 396 days.

*Why a new store.* `analytics:heat` is keyed by page, version and arm; a form appears on many
pages and is read across them. Its rows are also already large and contended (ADR-1297 made the
same measurement). `forms:*` stores hold personal answers and their eraser; mixing an
anonymous count into them would make it subject data. `funnels:stat` is rebuilt from events.

**Read.** `GET …/analytics/orgs/:orgId/forms/:formId/behavior?days=`. Fewer than 30 starts
answers `insufficient_data` with the shortfall. Each field shows the share who reached it,
typical time (median bucket), returns, corrections, errors and the share who left there. The
page states: "We record timing and counts. We never record what people type."

`submitted` is the browser's count. The screen also shows the server's `form.submitted` count
for the same days, and does not divide one by the other.

> **CORRECTED 2026-12-24 (P1 as built).** Four details differ from the text above:
> - **Outcomes are `seen | left | submitted`**, not `started | submitted | left`. One
>   event is sent per form shown on the page; `seen` means shown and never touched, so
>   `views` can be counted. A start is `left` + `submitted`.
> - **The form's fields reach analytics through a host seam** (`host/formFieldReader.ts`,
>   registered by forms at boot), not by analytics calling `getForm`: the ADR 0630 import
>   boundary forbids that import. Only countable keys and their labels cross it: no
>   hidden field, page break or field with a `sensitivity`.
> - **The store is declared with `defineCollection`** (schema, retention class) and has
>   no `kvAgeOut`: ADR 1221 D7 refuses a new age-out beside a class. A row is written only
>   on its own day, so the class window (last write + 396 days) is the age-out.
> - **The panel is on the form's own page** (`features/forms/FormBehaviorPanel.tsx`), shown
>   where heat maps are on. The "Forms" block on the Analytics page waits for #7287, which
>   is editing that page.

### D2 — visit paths, folded on read (BEH-13)

`GET …/analytics/orgs/:orgId/paths?from=<path>&days=&device=&source=` in new
`features/analytics/visitPaths.ts`. It groups page views by visitor key into visits with the
existing 30-minute rule, removes repeats of the same page, and returns up to 5 steps:

`{ visits, steps: [{ ix, nodes: [{ path, visits, leftHere }], links: [{ from, to, visits }] }], basis }`

- No derived store (ADR 0956 D1's reason): the analytics eraser and purger stay the only copies.
- Views with no visitor key are counted in `viewsWithoutVisitor` and are in no path.
- Under 30 visits: `insufficient_data`. A node or link with fewer than 5 visits is folded into
  "other pages", so a rare path cannot identify a person.
- Source is the visit's (the `pageBreakdown` rule, extracted and shared, not copied).
- `leftHere` means the visit's last recorded page. The page says a visitor may have read on.
- A funnel step appears by its path and links to the funnel's own stats. The two are not added.

The view is a list of steps with bars and a table alternative, keyboard reachable. It uses
existing tokens and no chart library.

### D3 — funnel splits by device and source (ANL-04)

`emitStepEvent` adds `device` (from `deviceClassOf`, `analytics/botTraffic.ts:37`, server-read)
and `source` (the eight source words of ADR-1288, from its classifier over `utm` and
referrer). Both are derived; no user agent or referrer is stored.

`FunnelStepDayStat` gains `byDevice` and `bySource`: `{ [word]: { views, completions } }`, built
in the existing rebuild. Older rows read as "not measured". `GET …/stats` accepts `device` or
`source`, one at a time. Revenue is not split: an order joins by step, not by visitor.

End-to-end test: a public visitor views two steps and completes one through the HTTP routes,
the rebuild route runs, and the stats route shows the counts under the right device and source.

> **CORRECTED 2026-12-24 (P3 as built).** The step event carries `device` and `source`;
> the viewer sends the referring site's host as `ref` (host only, read and dropped by the
> server). A visitor's split is taken from their FIRST view of the step (earliest instant,
> then event id), so it never depends on event order. A view with no class or a word
> outside the closed sets is counted in `views` and in no split; the split read returns
> that gap as `notMeasuredViews`, and the screen names it. A split read returns views,
> completions and the rate only (no revenue, timing or unattributed counts). The control
> is a "Split by" picker under the funnel's stats table (`FunnelSplitPanel`), which keeps
> the all-visitor table as it was.

### D4 — a page question is a form (BEH-15)

A survey is a normal form: same builder, consent text, spam checks, storage and eraser. There
is no survey entity.

- **Trigger, placement and frequency limit** belong to FRM-10
  (ADR 1324, whose `displayRules.ts` and `FormDef.displays` are
  the one rule engine). This ADR does not define a second one.
- The placement stamps `context.pageKey` on the submission, through the existing bounded
  `context`. The server normalises it with `normalizePageKey` (`heatIngest.ts`).
- `GET …/analytics/orgs/:orgId/page-answers?page=` returns, for forms placed on that page,
  answer **counts for choice fields only**. Text answers stay in Forms behind its own access.
- Fewer than 10 answers shows the count and no shares. Counts come from forms' own service
  function behind `authorizeOrgScope`, with the forms toggle checked, so there is one predicate.
- The heat map page shows the panel beside the map for the same page and period.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Extends `analytics` and `funnels`. One new store, justified in D1 |
| 2 | Toggle | D1 rides `analytics.heatmaps` (same purpose and data class; its description is updated). D2 rides `analytics`, D3 `funnels`, D4 `analytics` and `forms` |
| 3 | Workflow surface | `ctx.features.analytics.formBehavior` and `.paths` (reads) |
| 4 | Node pack | None now. The AI reads arrive with the ADR 0951 addition P3 |
| 5 | AI chat | Form findings join the ranked findings of the ADR 0951 addition P3 |
| 6 | Agent pack | Same |
| 7 | Public surface | Existing heat lane, uniform 204, existing budget. No new public route |
| 8 | RBAC | `workspace:read` on the org; uniform 404 |
| 9 | Replay / fork | Reads only |
| 10 | Frontend | "Forms", "Paths" and "Answers" blocks on the Analytics page; split control on funnel stats; "Form analysis" link from the Forms list |

## RFC verdict

None.

## Consent, tenancy, erasure, export

- Form events need the visitor's analytics consent, decided on the server per batch.
- `analytics:form-daily` names no person: `erasure: 'not-subject-keyed'`. It is removed with
  the org and when its form is deleted (`onFormDeleted`, `host/formLifecycle.ts`).
- Paths are computed from subject-keyed rows, so an erased visitor leaves the next read.
- The heat row's no-identifier test is extended to the new store.

## Alternatives weighed

- **Send answers, masked.** Rejected. The rule is never values, so none leave the browser.
- **Per-visitor form sessions.** Would allow funnels by person; adds personal data for little.
- **A `surveys` feature.** Rejected: it would copy the form builder, consent, spam and erasure.

## Phases (each one PR)

| Phase | Scope | Files | Accept when | Tests extended | Sabotage |
|---|---|---|---|---|---|
| P1 | D1 | `site/formCapture.ts`, `heatCapture.ts`, `heatIngest.ts`, `formBehavior.ts`, `routes.ts`, `PublicFormRenderer.tsx`, `siteForm.ts`, `FormBehaviorPanel.tsx` | A form filled with known strings sends none of them; a sensitive or unknown field is not stored; 29 starts withhold, 30 show | backend `adr0951-p1-heatmaps`, `heatmap-minimum-sample`; frontend `heatCapture`, `fieldSensitivityReplay`, `heatmapPanel` | Send `value` in the event: the closed parser and the no-content case both go red |
| P2 | D2 | `visitPaths.ts`, `analyticsService.ts` (shared visit source), `routes.ts`, `VisitPathsPanel.tsx` | Paths split at 30 minutes; rare nodes fold; an erased visitor disappears | backend `analytics-route`, `subject-erasure-feature-stores`; frontend `analyticsRound2` | Remove the small-node fold: the 4-visit case goes red |
| P3 | D3 | `funnels/routes.ts`, `funnelStats.ts`, funnel stats view | The end-to-end test above passes; old rows say "not measured" | backend `adr1023-funnels-honesty`; frontend `adr1023DetailHonesty` | Read the device from the request body: the forged-device case goes red |
| P4 | D4 | `routes.ts`, a counts function in `formsService.ts`, `PageAnswersPanel.tsx` | Text answers never appear; 9 answers show no shares | backend `analytics-route`; frontend `heatmapPanel` | Include a text field: red |

P4 waits for FRM-10. New org routes are added to `adr1185-iso10-cross-tenant-routes`.

## Dependencies and overlaps

- #7277 supplies the source classifier (D3). #7287 also edits `heatCapture.ts` and `routes.ts`.
- `forms-funnels`: P1 and P4 edit both form renderers; FUN-07 draws P3's numbers on the flow
  and must not build a second split; FRM-10 owns placement.
- `engage` ENG-09 (page guides) should use FRM-10's frequency limiter too.

## Open questions (default chosen)

1. Forms opened on their own page (`/f/:formId`) name no site, so they have no consent context
   and are not measured. Default: leave out and say so.
2. Should answers be shown next to individual recordings? Default: no. That would link a
   person's answer to their recording, which is a replay privacy change only the user can make.
