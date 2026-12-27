/**
 * ADR 0331 §D4-A — the renderer-convergence bridge: maps the public form
 * render schema (`FormField`, the forms feature's five-type authoring union)
 * onto the ADR 0197 `DerivedField` shape so client validation reuses the ONE
 * `validateInputs` engine (`runs/inputSchemaForm.ts`) instead of growing a
 * third. Adaptation (recorded in the ADR): `textarea` has no `FieldKind`, so
 * it validates as `text` and only the RENDERER distinguishes the control;
 * `select` maps to `enum`, `checkbox` to `boolean`. Error keys returned by
 * the engine live in the `runs` i18n namespace (`errRequired`, `errEmail`,
 * `errEnum`) — the public renderer translates them from there.
 */

import { validateInputs, type DerivedField, type FieldError } from '../../../lib/formEngine.js';
import { formSteps, visibleFields, type FieldWhen, type FormStep } from '../../../lib/formVisibility.js';
import { isCalendarDate, isPhoneShaped } from './fieldFormats.js';

// ADR 0808 — the visibility rule lives in `lib/` so the custom-domain runtime can
// use it without importing this feature; callers here keep their import.
export { formSteps, visibleFields, type FieldWhen, type FormStep };

/** The public render schema's field shape (`GET /public-forms/:formId`). */
export interface PublicFormField {
  key: string;
  label: string;
  /** ADR 0558 — `pageBreak` is a step marker: `label` names the step, `when`
   *  says when it is shown, and it is never a question (never validated or sent). */
  type: 'text' | 'email' | 'number' | 'textarea' | 'select' | 'checkbox' | 'tel' | 'date' | 'pageBreak' | 'multiselect' | 'hidden';
  required: boolean;
  options?: string[];
  /** UX_UPGRADE-forms F-G1 — optional per-field help text (authored in the
   *  builder, rendered under the control via `ui/Field`'s `help`). */
  description?: string;
  /** F9 — number-only authored constraints (mirrors `formsService.FormField`). */
  min?: number;
  max?: number;
  step?: number;
  /** ADR 0808 — conditional visibility: the workflow edge-condition grammar over
   *  `fields.<key>` of an earlier field (the server validates it at authoring). */
  when?: FieldWhen;
  /** ADR 0951 D2 — stamped on the control as `data-owx-sensitivity`, so session
   *  recording never records the page (`replayCapture.NEVER_RECORD_SELECTOR`). */
  sensitivity?: 'payment' | 'health' | 'credential';
  /** Issue 6237 — HTML autofill token, passed to the control as `autoComplete`. */
  autocomplete?: string;
  /** ADR 1323 D1 — a `select` drawn as radio buttons. */
  display?: 'radio';
  /** ADR 1323 D1 — a `hidden` field's source: the link parameter, else the fixed value
   *  (which the server applies whatever is posted). */
  hidden?: { param?: string; value?: string };
  /** ADR 1323 D1 — the author's words for a failed check of this field. */
  errorMessage?: string;
  /** ADR 1323 D2 — the consent words under a checkbox, and their version. The submit names
   *  the version it showed for every ticked box; a changed text is refused. */
  consent?: { text: string; version: number };
}

/** ADR 1323 D2 — the consent versions a form showed, one per consent box. */
export function consentVersionsOf(fields: PublicFormField[]): Record<string, number> {
  return Object.fromEntries(fields.filter((f) => f.type === 'checkbox' && f.consent).map((f) => [f.key, f.consent!.version]));
}

/** ADR 1323 D1 — a hidden field is filled from the link, never shown and never judged here. */
const asked = (f: PublicFormField): boolean => f.type !== 'pageBreak' && f.type !== 'hidden';

/** ADR 1323 D1 — the hidden fields' values from a page address (`?campaign=spring`), capped
 *  like any answer. A field with no parameter, or a parameter not in the address, gets
 *  nothing: the server applies its fixed value. */
export function hiddenValuesFrom(fields: PublicFormField[], search: string): Record<string, string> {
  const query = new URLSearchParams(search);
  const out: Record<string, string> = {};
  for (const f of fields) {
    const param = f.type === 'hidden' ? f.hidden?.param : undefined;
    const v = param ? query.get(param)?.trim() : undefined;
    if (v) out[f.key] = v.slice(0, 5000);
  }
  return out;
}

// `number` maps to the engine's EXISTING `number` FieldKind (`formEngine.ts:25`)
// — no new validation machinery, the same reuse this bridge exists for.
// ADR 1323 D1 — a multiselect is judged by `choiceErrors` below (the engine has no list
// kind); it reaches the engine as optional text so only `choiceErrors` speaks for it.
const KIND_BY_TYPE = { text: 'text', email: 'email', number: 'number', textarea: 'text', select: 'enum', checkbox: 'boolean', tel: 'text', date: 'text', multiselect: 'text' } as const;

export function toDerivedFields(fields: PublicFormField[]): DerivedField[] {
  // ADR 0558 — a step marker is never a question, whatever list it arrives in.
  return fields.flatMap((f) => (f.type === 'pageBreak' || f.type === 'hidden' ? [] : [{ ...f, type: f.type }])).map((f) => ({
    name: f.key,
    kind: KIND_BY_TYPE[f.type],
    label: f.label,
    required: f.type === 'multiselect' ? false : f.required,
    ...(f.type === 'select' ? { options: f.options ?? [] } : {}),
  }));
}

/** Client-side validation mirroring the server's `validateValues` semantics,
 *  through the shared ADR 0197 engine. */
/**
 * F1 (round 2 BLOCKER) — the renderer stores every text-shaped input as a
 * STRING (the server wire demands strings and coerces server-side,
 * `formsService.validateValues`), but the engine's `number` kind judges
 * `typeof v === 'number'`. Without this bridge a filled number field ALWAYS
 * failed "Enter a number" and the form could never be submitted. Coerce a
 * numeric string to its number FOR JUDGEMENT ONLY — the submitted wire value
 * stays the string the server demands; a non-numeric string passes through
 * and fails honestly.
 */
function engineValues(fields: PublicFormField[], values: Record<string, unknown>): Record<string, unknown> {
  let out = values;
  for (const f of fields) {
    if (f.type !== 'number') continue;
    const v = values[f.key];
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) {
        if (out === values) out = { ...values };
        out[f.key] = n;
      }
    }
  }
  return out;
}

/** ADR 1323 D1 — the engine reads a multiple-choice answer as optional text, so it is
 *  left out of what the engine sees; `choiceErrors` judges it. */
function textOnly(fields: PublicFormField[], values: Record<string, unknown>): Record<string, unknown> {
  const multi = fields.filter((f) => f.type === 'multiselect').map((f) => f.key);
  if (multi.length === 0) return values;
  const out = { ...values };
  for (const k of multi) delete out[k];
  return out;
}

/** R2 F3 — mirror the server's per-field length cap (formsService MAX_FIELD_LEN
 *  5000) so an over-long answer is named AT THE FIELD instead of surfacing as a
 *  generic 400 after submit that retrying can never fix. */
const MAX_FIELD_LEN = 5000;

function lengthErrors(fields: PublicFormField[], values: Record<string, unknown>): FieldError[] {
  const out: FieldError[] = [];
  for (const f of fields) {
    const v = values[f.key];
    if (typeof v === 'string' && v.length > MAX_FIELD_LEN) out.push({ name: f.key, key: 'errTooLong' });
  }
  return out;
}

/** F9 — the client mirror of the server's number constraints, in the same
 *  local layer as `lengthErrors` (the engine has no range kinds, and its other
 *  consumers don't want them — extending it here keeps the seam forms-local).
 *  Same epsilon-tolerant step check as the server: floats make 0.3/0.1 into
 *  2.9999…96, and rejecting an exact-looking value over binary representation
 *  would be the client lying about what the server will accept. */
function constraintErrors(fields: PublicFormField[], values: Record<string, unknown>): FieldError[] {
  const out: FieldError[] = [];
  for (const f of fields) {
    if (f.type !== 'number') continue;
    const v = values[f.key];
    if (typeof v !== 'string' || v.trim() === '') continue;
    const num = Number(v);
    if (!Number.isFinite(num)) continue; // the engine's errNumber already owns this
    if (f.min !== undefined && num < f.min) { out.push({ name: f.key, key: 'errMin', values: { min: f.min } }); continue; }
    if (f.max !== undefined && num > f.max) { out.push({ name: f.key, key: 'errMax', values: { max: f.max } }); continue; }
    if (f.step !== undefined) {
      const base = f.min ?? 0;
      const ratio = (num - base) / f.step;
      if (Math.abs(Math.round(ratio) - ratio) > 1e-9) out.push({ name: f.key, key: 'errStep', values: { step: f.step } });
    }
  }
  return out;
}

/** Campaign Studio FRM-01 — phone and date, judged by the server's own rules (`fieldFormats.ts`). */
function formatErrors(fields: PublicFormField[], values: Record<string, unknown>): FieldError[] {
  const out: FieldError[] = [];
  for (const f of fields) {
    const v = values[f.key];
    if (typeof v !== 'string' || v.trim() === '') continue;
    if (f.type === 'tel' && !isPhoneShaped(v)) out.push({ name: f.key, key: 'errPhone' });
    if (f.type === 'date' && !isCalendarDate(v)) out.push({ name: f.key, key: 'errDate' });
  }
  return out;
}

/** ADR 1323 D1 — a multiple-choice answer, judged as the server judges it: required means
 *  at least one ticked option, and only declared options count. */
function choiceErrors(fields: PublicFormField[], values: Record<string, unknown>): FieldError[] {
  const out: FieldError[] = [];
  for (const f of fields) {
    if (f.type !== 'multiselect') continue;
    const v = values[f.key];
    const picked = Array.isArray(v) ? v : [];
    if (picked.some((x) => typeof x !== 'string' || !(f.options ?? []).includes(x))) out.push({ name: f.key, key: 'errEnum' });
    else if (f.required && picked.length === 0) out.push({ name: f.key, key: 'errRequired' });
  }
  return out;
}

/** R2 F4 — a required checkbox must be TRUE (consent semantics): the engine
 *  treats `false` as a present value, so check-then-uncheck satisfied
 *  "required". Mirrors the server rule exactly. */
function consentErrors(fields: PublicFormField[], values: Record<string, unknown>): FieldError[] {
  return fields
    .filter((f) => f.type === 'checkbox' && f.required && values[f.key] === false)
    .map((f) => ({ name: f.key, key: 'errRequired' as const }));
}

export function validatePublicValues(all: PublicFormField[], values: Record<string, unknown>): FieldError[] {
  const fields = all.filter(asked);
  const engine = validateInputs(toDerivedFields(fields), engineValues(fields, textOnly(fields, values)));
  const extras = [...choiceErrors(fields, values), ...lengthErrors(fields, values), ...consentErrors(fields, values), ...constraintErrors(fields, values), ...formatErrors(fields, values)];
  const flagged = new Set(engine.map((e) => e.name));
  return [...engine, ...extras.filter((e) => !flagged.has(e.name))];
}

/**
 * UX_UPGRADE-forms F-G2 — validate ONE field, for the on-blur pass. Runs the
 * same engine over a single-field slice, so inline feedback can never disagree
 * with what submit will say (a second, looser client rule is how "it looked
 * fine until I pressed submit" happens).
 */
export function validatePublicField(
  fields: PublicFormField[],
  key: string,
  values: Record<string, unknown>,
): FieldError | undefined {
  const field = fields.find((f) => f.key === key);
  if (!field || !asked(field)) return undefined;
  const one = { [key]: values[key] };
  return choiceErrors([field], one)[0]
    ?? validateInputs(toDerivedFields([field]), engineValues([field], textOnly([field], one)))[0]
    ?? lengthErrors([field], one)[0]
    ?? consentErrors([field], one)[0]
    ?? constraintErrors([field], one)[0]
    ?? formatErrors([field], one)[0];
}
