# ADR 1323 — Forms: more answer kinds, versioned consent, combined conditions, contact mapping and scored results

Status: Accepted (2026-12-22, user direction: build all planned work)
Date: 2026-12-22
Feature: `forms` (extends ADR 0017, 0330, 0558, 0627, 0808, 0850). No new package, toggle, store, route family or agent tool.
Requirements: FRM-01 (R1), FRM-05 (R1), FRM-03 (R2), FRM-08 (R2)

## Context

The form is the one capture primitive. These four gaps are fields on its definition and
on its submission, so they belong to `forms`. A quiz, a calculator and an assessment are
forms with a scoring block, not a new kind of thing.

### Boundaries audit (origin/main `f3d6e28813`; paths under `backend/typescript/src/`)

| Seam reused | Where | What is missing |
|---|---|---|
| Field kinds, one sanitizer, one validator | `features/forms/formsService.ts:39` (`FIELD_TYPES`), `:530` (`sanitizeFields`), `:966` (`validateValues`) | multi-choice, hidden, radio look, author error text |
| Consent snapshot at capture | `formsService.ts:236` (`optIn`), `:1145` (`optInSnapshot`) | only the email opt-in label is kept, with no version |
| Conditions | `host/formFieldConditions.ts:38` (`sanitizeWhen`), `:75` (`fieldVisibility`), `:112` (`sanitizeAnswerCondition`), `:127` (`firstMatchingRule`) | one condition per question or ending |
| Operators | `host/edgeConditionMapping.ts:79`: equals, notEquals, contains, truthy, falsy only | nothing numeric, so a score range cannot be a condition |
| Endings, redirect | `formsService.ts:132` (`FormEnding`), `:724` (`endingFor`), `:743` (`redirectTarget`) | chosen by answer only |
| Contact write | `features/crm/formsSubmissionSink.ts:37` (`deriveContact`), `:123` | maps first email, `name`, `company` only |
| Contact custom fields | `features/crm/entities/fieldDefs.ts:77` (`listContactFieldDefs`), `:234` (`resolveContactCustomFields`) | never fed by a form |
| Contact edit by a person | `features/crm/contactsService.ts:741` (`updateContact`), `:804` (`addContactIdentifier`) | no suggestion from a form |
| Two renderers of one definition | `frontend/react/src/features/forms/render/PublicFormRenderer.tsx`; `features/forms/siteForm.ts` (custom domains) | both must gain every kind below |

Already done and not re-planned: `tel` and `date` kinds, steps (`pageBreak`), several
endings, redirect to an own domain, sink retry (`sinkRetry.ts:119`), lead source
(`formsSubmissionSink.ts:72`).

## Decision

### D1 — Answer kinds (FRM-01)

- **Radio is a look, not a kind.** `FormField.display?: 'radio'`, valid on `select` only.
  Storage, conditions, erasure and packs are untouched.
- **`multiselect`** is a new kind. `Submission.values` widens to
  `string | number | boolean | string[]`. The array holds only declared options, no
  duplicates, in option order. `contains` already matches array members
  (`executor/scheduler.ts:259`), so conditions work without a new operator.
- **`hidden`** is a new kind: `hidden: { param?: string; value?: string }`. The value is
  the page address parameter `param`, else the fixed `value`. It is visitor-supplied text:
  capped by `MAX_FIELD_LEN`, never an identity, never a routing owner, never a price. It
  cannot be required, conditional or marked `sensitivity`. The builder names it "Filled
  from the link". `email`-shaped parameters are refused as `param` (`email`, `e-mail`,
  `phone`), so a link never carries an address into a form by our design.
- **`errorMessage?: string`** (200 characters) replaces the default text for a failed
  check of that field, in both renderers. The machine `reason` code is unchanged.

### D2 — Consent text is versioned and stored (FRM-01)

- `FormField.consent?: { text: string }` on a `checkbox`. `updateForm` computes
  `version` (integer) and `textHash` (sha256 of the text); the version rises only when
  the text changes, and a caller cannot set either.
- `Submission.consents?: Array<{ field, text, textHash, version, given: boolean, at }>`,
  written by the same snapshot step as `optIn`, from the **stored form**, never from the
  request. A consent box is never pre-ticked and (`optInIsRequired`, `:680`) the existing
  rule that a marketing opt-in cannot be required stays.
- The snapshot is evidence. It does not grant anything by itself: the email grant stays
  with `features/email/formsConsentSink.ts` and its `optIn` rule.
- If the visitor's loaded form is older than the stored text, the submit carries the
  `consentVersion` it showed. A mismatch is a typed `consent_text_changed` 409 and the
  renderer re-shows the box unticked. A person never consents to words they did not see.

### D3 — More than one condition (FRM-03)

`FormField.whenAll?: FieldWhen[]` and `FormEnding.whenAll?: FieldWhen[]`, 2 to 5 rows,
all must hold. `when` and `whenAll` are exclusive. Each row passes the existing sanitizer.
"Any of" is two endings, or a `multiselect` with `contains`; it gets no syntax. No second
expression language is added. Evaluation stays in `host/formFieldConditions.ts`, mirrored
once in `render/deriveFields.ts` and pinned by the shared `render/whenCases.json`.

### D4 — Scoring (FRM-08)

```ts
FormDef.scoring?: {
  version: number;                      // host-set, rises on change
  points?: Array<{ field: string; option: string; points: number }>;   // integers, -1000..1000
  steps?: Array<{ key: string; label?: string; op: 'add'|'subtract'|'multiply'|'divide'|'min'|'max'|'round';
                  a: Operand; b?: Operand; show?: 'number'|'money'|'percent' }>;       // max 20
  bands?: Array<{ bandId: string; label: string; from: number; to: number }>;         // of the score, max 10
  bandOf?: string;                      // a step key; default: the points total
}
type Operand = { field: string } | { step: string } | { number: number };
Submission.result?: { scoringVersion: number; score: number|null; band?: string; outputs: Array<{ key, value: number|null }> }
```

- `steps` is an ordered list over earlier steps and number fields. There is no parser and
  no formula text, so nothing can be injected and no loop is possible.
- A pure module `features/forms/formScoring.ts` computes the result **on the server**, in
  `recordSubmission` before the row is written. The browser's number is never read.
  Hidden-by-condition fields count as absent. Divide by zero, a missing number or a
  non-finite value gives `null`, shown as "We could not work this out", never 0.
- Bands must not overlap and must not leave a gap inside their range (400 at save).
- An ending may match a result: the condition's `left` may be `result.band`. This is
  admitted by `sanitizeAnswerCondition` for endings only, never for a question.
- An ending message may contain `{{result.score}}`, `{{result.band}}` and
  `{{result.<stepKey>}}`. Only declared names; an unknown one is a 400 at save. The value
  is formatted in the visitor's language and inserted as text, never as markup.
- `points` never leaves the server: the public projection carries `scored: true` only, so
  the answers of a quiz are not in the page source.
- A calculator shows its result after submit. It is an estimate, and the builder requires
  a short note text (`scoring.note`) when any step shows money.

### D5 — Contact mapping (FRM-05)

- `FormDef.contactMap?: Array<{ field: string; to: 'name'|'email'|'phone'|'company'|`custom:${string}` }>`.
  Absent keeps today's `deriveContact` rule. Each `custom:` key must be a live contact
  field definition of compatible type (checked at save and again at delivery; a deleted
  definition drops that one value and marks the submission, never the contact).
- **A new contact** gets every mapped value. Phone goes through the identifier writer.
- **An existing contact is never written by an anonymous post** (ADR 0627 D6 stands).
  Instead its page shows "This person sent new details": a list derived on read from
  submissions with that `contactId`, the map and the current record. A person applies one
  value or all, through `updateContact`. Nothing is stored for a suggestion; "Dismiss"
  sets `Submission.suggestionDismissedAt`.
- The result band and score are added to the submission's activity on the contact, as
  text. They are not a CRM lead score: ADR 0954 owns grades and reads a form's answers
  through its own evidence.

### New surfaces, and why none is a new owner

One route on an existing family: `GET` and `POST …/crm/contacts/:contactId/form-suggestions`
belongs to crm, because it writes a contact under crm's rules. It reads forms through
`formsService`. No store: forms rows already hold the facts.

## Matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | `features/forms`; the map and suggestions in `features/crm` |
| 2 | Toggle | `forms`, `crm` as they are. None new |
| 3 | Workflow surface | `ctx.features.forms` returns `consents` and `result` with a submission |
| 4 | Node pack | `feature.forms.nodes`: `get-submission` output gains `result` and `consents` (minor version) |
| 5 | AI chat | No new tool. `list-forms` reports `scored: true` |
| 6 | Agent pack | Lead Insights reads bands through its existing tools |
| 7 | Public surface | Same two public routes; the 201 gains `result` (score, band, shown outputs) |
| 8 | RBAC | Form edits and suggestion apply need `workspace:write` on the org; reads `workspace:read` |
| 9 | Replay / fork | A result is computed once and stored with its `scoringVersion`; a replay reads it. Nodes stay read-only |
| 10 | Frontend | `FormDetailPage.tsx`, `FieldWhenEditor.tsx`, `FormEndingsEditor.tsx`, both renderers, four locales |

## RFC verdict

Host-extension. No RFC. Form content packs (RFC 0137, 0177) keep their closed vocabulary:
the new kinds, `whenAll`, `consent` and `scoring` are not pack-authorable, and
`host/formContentPackLoader.ts` keeps refusing or degrading an unknown type to text as
the RFC says.

## Authorization, tenancy, consent, erasure, replay

- Every read and write stays tenant and org guarded by the functions listed above.
- `consents`, `result` and array values live on `forms:submission`, so
  `eraseFormsSubject` and `exportFormsSubject` (`features/forms/erasure.ts:133`, `:202`)
  must cover them: erasure clears values and outputs, and keeps `textHash`, `version`,
  `given` and `at` with no person attached. The matcher must look inside arrays.
- A held submission has a stored result but reaches no contact until it is released.
- Session recording already masks sensitive fields; hidden values are never in the replay.

Readers of `Submission.values` that P1 must update for arrays: `features/forms/surface.ts`,
`erasure.ts`, `siteForm.ts`, `features/crm/formsSubmissionSink.ts`,
`features/webinars/formsSubmissionSink.ts`, `features/service-desk/intake.ts`,
`features/email/formsConsentSink.ts`, and the submissions table and CSV in `FormDetailPage.tsx`.

## Alternatives

- A `quiz` package: a second capture route, store, eraser and renderer. Refused.
- A formula string: a second expression language to parse and secure. Refused.
- Overwriting an existing contact from the form: anyone can type another person's address.
- Filling only the empty fields of an existing contact: still lets a stranger plant a
  phone number on someone's record. The suggestion is one click and safe.

## Phases (each one PR)

**P1 — answer kinds and author messages (FRM-01).** Files: `formsService.ts`,
`siteForm.ts`, `siteFormStrings.ts`, `erasure.ts`, the readers above, both frontend
renderers, builder. Accept: each kind submits through both doors with the same verdict;
an undeclared option is refused; a hidden value is stored and capped. Tests:
`forms-service.test.ts`, `custom-domain-form.test.ts`, `form-cap-parity.test.ts`,
`PublicFormRenderer.test.tsx`. Sabotage: drop the option check for arrays; make the
eraser skip arrays. Each must turn a case red.

**P2 — versioned consent (FRM-01).** Files: `formsService.ts`, `publicSubmit.ts`, both
renderers. Accept: the stored text equals the text shown; a stale version is refused.
Tests: `adr0850-forms-capture-boundary.test.ts`. Sabotage: snapshot from the request body.

**P3 — contact mapping and suggestions (FRM-05).** Files: `formsSubmissionSink.ts`,
`contactsService.ts` (read only), crm routes, contact page. Accept: a new contact has the
phone and custom fields; an existing contact is byte-identical after an anonymous post
and shows the suggestion. Tests: `forms-contact-lead-source.test.ts`,
`forms-lead-retry.test.ts`. Sabotage: call `updateContact` in the attach arm.

**P4 — combined conditions (FRM-03).** Files: `host/formFieldConditions.ts`,
`deriveFields.ts`, `whenCases.json`, the two editors. Tests:
`adr0808-form-conditional-visibility.test.ts`, `deriveFields.when.test.ts`. Sabotage:
evaluate with "any" instead of "all".

**P5 — scoring (FRM-08; after P4).** Files: `formScoring.ts` (new module),
`formsService.ts`, routes projection, builder "Score" panel, both renderers. Accept: the
design's downtime calculator can be built with no code; the public definition contains no
points; a tampered client score is ignored. Tests: `forms-service.test.ts`,
`forms-route.test.ts`. Sabotage: return `points` in the projection; read a posted score.

## Dependencies and overlaps

- Area analytics owns field timing and abandonment (BEH-06). It hooks
  `PublicFormRenderer.tsx`; this ADR changes the same file. Land P1 first.
- ADR 1326 reads `values` and `result` for its rules (P5 first).
- Area crm: CRM-04 may use a form's band as evidence. It reads the submission; it does not
  copy the score.
- PR #7270 also edits `publicSubmit.ts`.

## Open questions (default chosen)

1. May a required checkbox carry consent text? Yes for terms, no for marketing (existing rule).
2. May a workspace show the score before the email is given? No. The result comes with the submit.
3. Should an old quiz result be recomputed when points change? No. It keeps its version.
