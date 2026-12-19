# ADR 0558 — Multi-page forms: the minimum credible floor

Status: Accepted (decided 2026-12-19); build the multi-page forms floor

> **DECIDED 2026-12-19 (user, release manager session 76):** accept and build the multi-page forms floor: `pageBreak`, per-step validation, back, and a single-condition skip, all enforced on the server.
>
> Prior Status line, kept for the record: Proposed

Status: implemented (P1–P3, 2026-12-19; P4 deferred by decision). Was: Proposed → Accepted 2026-12-19.
Date: 2026-08-13
Origin: UX_UPGRADE-forms round 3 (/feature-refinement) over F-G4, deferred in
R1 and R2 as "a feature program, not a UX pass". The R2 market refresh
(2026-08-08, cited in the tracker) defined the floor this ADR scopes: **named
steps, Next-gated per-step validation, back-preserves-data, conditional skip**
— Tally ships all of it on the free tier.

> **DECIDED 2026-12-19 (user, release manager session 76):** ACCEPT + BUILD the
> multi-page forms floor — `pageBreak`, per-step validation, Back, single-condition
> skip, server-enforced. The open questions below are answered: a `pageBreak`
> **counts toward `MAX_FIELDS`**; a submit carrying values for a step that was
> skipped is **REJECTED with a typed, explained error** (not silently dropped);
> **P4** (agent authoring, per-step abandonment analytics) is **deferred**.

## Decision (proposed)

Extend the `forms` feature (toggle unchanged) with a `pageBreak` FIELD TYPE —
a **deliberate ADR 0516 catalog change**, exactly the shape the enforced-closed
catalog exists to make explicit rather than drive-by:

- **Model**: `pageBreak` joins `FIELD_TYPES` carrying `label` (the step name)
  and an optional `skipIf?: { field: string; equals: string | boolean }` — one
  condition, one target field, referencing an EARLIER field key (validated in
  `sanitizeFields` the way `IntakeBinding` cross-validates field refs today).
  No nested logic trees in the floor: Tally's own floor is single-condition
  skip, and an expression language is a later program.

  > **CORRECTION 2026-12-19 (implementation) — no `skipIf`; the break carries
  > the ADR 0808 `when`.** This ADR was written (2026-08-13) before ADR 0808
  > shipped conditional field visibility, whose rule is "no second expression
  > language": a field's `when` IS the workflow edge-condition grammar,
  > validated by `sanitizeWhen` and evaluated by the executor's own
  > `evaluateCondition`. A bespoke `skipIf: {field, equals}` would have been
  > exactly that second language. So a `pageBreak` carries an optional `when`
  > — still ONE condition on ONE earlier field, the floor the user accepted —
  > and its meaning is *show this step when* (the inverse of `skipIf`; a step
  > whose `when` fails is skipped). The builder authors it with the existing
  > `FieldWhenEditor` ("Show this step …"). A condition may not name a page
  > break (it collects no answer): refused as `when_names_page_break`.
- **Fill renderer**: fields partition into steps at each `pageBreak`; Next
  runs `validatePublicValues` over the CURRENT step's fields only (the
  existing per-field machinery, filtered); Back preserves values (state
  already lives in one `values` map — nothing to build); a skipped step is
  never rendered and its values are EXCLUDED from submit (a skipped step's
  stale values leaking into the submission would be the silent-loss family).
- **Progress**: step N of M with the authored names; the localStorage resume
  (R2's F-G5 Tally model) keys per form and restores the step index.
- **Server**: `validateValues` is UNCHANGED for values — it already validates
  the whole form; `pageBreak` fields carry no submitted value (the honeypot
  precedent: a reserved non-data field). Skip conditions are re-evaluated
  SERVER-SIDE at submit so a hand-crafted POST cannot smuggle values into a
  step the authored logic skipped (fail-closed: values for skipped fields are
  rejected, not dropped — dropping would be silent loss of what the client
  sent; rejection names the mismatch).
- **Builder**: a `pageBreak` row authors the step name + the one skip
  condition from a dropdown of earlier fields.

  > **As built (P1):** the skip is evaluated by ONE function,
  > `host/formFieldConditions.ts` `fieldVisibility`, which `validateValues`,
  > the no-script custom-domain renderer and `visibleFieldKeys` all call; the
  > SPA mirror is `lib/formVisibility.ts` `formSteps`. A value for a field of a
  > skipped step throws `validation_error` 400 with
  > `details: { field, reason: 'step_skipped', step }` and a message naming the
  > step; an empty value or an unticked box is not an answer and passes. A
  > field hidden by its OWN `when` inside a shown step is still dropped
  > (ADR 0808 unchanged). A step with no question (a trailing break, or two in
  > a row) is refused at authoring as `empty_step`.

## Boundaries audit

- Catalog: `FIELD_TYPES` is the single owner (`formsService.ts:24-30`), closed
  and ratchet-enforced (ADR 0516); this is the sanctioned extension path.
- Validation: `validatePublicValues`/`validatePublicField`
  (`deriveFields.ts`) already validate arbitrary field subsets — step gating
  is a FILTER, not new machinery.
- Resume: the R2 localStorage resume owns device-side persistence; the step
  index is one more key in the same record.
- No route changes; no new toggle; **no wire** (host frontend + the existing
  submit endpoint). RFC verdict: **host-ext, no RFC**.

## Alternatives weighed

- **A separate `pages[]` model** (fields grouped by page object) — rejected:
  it forks the field list every consumer walks (inbox, CSV export, intake
  bindings, the agent lane) and makes single-page forms a special case. A
  break-marker in the EXISTING list keeps every walker working unchanged.
- **Full conditional logic** (per-field show/hide expressions) — deferred; the
  floor is per-STEP skip with one condition. The catalog stays closed until
  the next deliberate change.
- **Do nothing** — the market row stands against it; every leader ships this
  free, and single-long-page is the top abandonment complaint in the cited
  practice.

## Open questions

- [x] Does `pageBreak` count toward `MAX_FIELDS` (proposed: yes — it is a row
      the builder manages)? **DECIDED 2026-12-19: yes.**
- [x] Analytics: per-step abandonment needs the funnels seam; deferred to the
      funnels feature rather than grown here. **DECIDED 2026-12-19: deferred (P4).**
- [x] The agent lane (`forms` chat tools) should AUTHOR page breaks — phase 2,
      after the human surface proves the model. **DECIDED 2026-12-19: deferred (P4).**
      Until then a form-content pack cannot author a break either: packs speak
      the RFC 0137 wire vocabulary, which has no step marker, so the pack loader
      refuses one and the conformance seam's `hostControls` omits it.
- [x] *(added at implementation)* A submit carrying values for a skipped step:
      **DECIDED 2026-12-19: rejected with a typed, explained error**, never dropped.

## Phased plan

| Phase | Scope | Verify |
|---|---|---|
| P1 | Model + sanitize (`pageBreak`, skipIf cross-validation) + server-side skip re-evaluation (fail-closed rejection) | backend tests + probes |
| P2 | Fill renderer partition/Next/Back/skip + progress + resume step index | renderer tests incl. the skipped-values exclusion |
| P3 | Builder authoring row + i18n ×4 + inbox/CSV walkers verified unchanged | builder tests; export goldens |
| P4 | Agent-lane authoring + per-step abandonment (funnels seam) | deferred until P1-P3 prove the model |

## Implementation record (2026-12-19)

| Phase | Commit | What landed | Verified by |
|---|---|---|---|
| P1 | `a356aad9cc` | `pageBreak` in `FIELD_TYPES`; `sanitizeFields` strips a break to `{key,label,type,required:false,when?}`, refuses an empty step and a condition naming a break, counts breaks toward `MAX_FIELDS`; the intake binding cannot name a break; `fieldVisibility` (one evaluator) and the fail-closed `step_skipped` refusal in `validateValues`; the no-script custom-domain form draws each step as a `<fieldset>`/`<legend>` with the "used only when" note and names a skipped-step answer at its question (`errStepSkipped`, 4 locales); the conformance seam's `hostControls` omits the marker | `test/adr0558-forms-multipage.test.ts` (incl. end-to-end over the public submit route), `test/custom-domain-form.test.ts` (new ADR 0558 case), `test/site-form-strings-parity.test.ts` |
| P2 | `be81a1c9ab` | `lib/formVisibility.ts` `formSteps` (client mirror; `visibleFields` now never returns a break or a skipped step's field); `PublicFormRenderer`: step progress (a visually-hidden "Step N of M:" prefix in the step heading, which takes focus on every change), Next validates only the current step, Back never validates and keeps every answer, a skipped step is never drawn or sent, the device draft resumes on the step left; a form with no break renders exactly as before; the custom-domain visitor runtime hides a skipped step and disables its questions | `adr0558MultiPage.test.tsx`, `site/__tests__/siteFormSteps.test.ts`, existing renderer suites |
| P3 | `be81a1c9ab` | Builder: "Add page break", a break row with a step-number hint, step name, the one condition ("Show this step …"), and no Required/help/sensitivity/autofill controls; a break is never offered as a condition controller or an intake field; an empty step is a named save blocker; the CSV export gets no column for a break (inbox and agent tools walk `submission.values`, which never carries a break key — pinned server-side); i18n in all four forms catalogs (`en`, `es`, `fr`, `pt-BR`) | `adr0558Builder.test.tsx`, `form-cap-parity.test.ts` (client ⇔ service `FIELD_TYPES`) |
| P4 | — | Deferred by decision (agent-lane authoring, per-step abandonment via funnels) | — |

Not in the floor, by scope: the no-script custom-domain form shows every step on
one page (as named sections), not one page at a time; paging there is a later
enhancement of the visitor runtime.

