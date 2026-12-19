/**
 * ADR 0331 §D4-A — the renderer-convergence bridge: FormField → DerivedField
 * mapping feeds the ONE ADR 0197 validation engine. Pins the kind mapping
 * (textarea validates as text — the recorded adaptation), required/email/enum
 * semantics matching the server's `validateValues`, and checkbox tolerance.
 * Sabotages that redden it (grade-tests wave 8): mapping textarea off `text`,
 * dropping the select options, the F1 number coercion, the F9 min/step/epsilon
 * mirror, the per-field constraint fallback, and a required-only consent rule
 * that judges optional checkboxes too.
 */
import { describe, it, expect } from 'vitest';
import { toDerivedFields, validatePublicValues, validatePublicField, type PublicFormField } from '../render/deriveFields.js';

const FIELDS: PublicFormField[] = [
  { key: 'name', label: 'Name', type: 'text', required: true },
  { key: 'email', label: 'Email', type: 'email', required: true },
  { key: 'bio', label: 'Bio', type: 'textarea', required: false },
  { key: 'topic', label: 'Topic', type: 'select', required: true, options: ['A', 'B'] },
  { key: 'agree', label: 'Agree', type: 'checkbox', required: false },
];

describe('toDerivedFields', () => {
  it('maps the five authoring types onto the ADR 0197 kinds (textarea → text)', () => {
    const kinds = Object.fromEntries(toDerivedFields(FIELDS).map((f) => [f.name, f.kind]));
    expect(kinds).toEqual({ name: 'text', email: 'email', bio: 'text', topic: 'enum', agree: 'boolean' });
  });
});

describe('validatePublicValues', () => {
  it('passes a valid submission', () => {
    expect(validatePublicValues(FIELDS, { name: 'A', email: 'a@x.com', topic: 'A', agree: true })).toEqual([]);
  });

  it('flags missing required, bad email, and off-options enum', () => {
    const errs = validatePublicValues(FIELDS, { email: 'nope', topic: 'C' });
    const byName = Object.fromEntries(errs.map((e) => [e.name, e.key]));
    expect(byName.name).toBe('errRequired');
    expect(byName.email).toBe('errEmail');
    expect(byName.topic).toBe('errEnum');
  });

  it('an optional checkbox may be false or absent (checkbox tolerance)', () => {
    const rest = { name: 'A', email: 'a@x.com', topic: 'A' };
    expect(validatePublicValues(FIELDS, { ...rest, agree: false })).toEqual([]);
    expect(validatePublicValues(FIELDS, rest)).toEqual([]);
  });
});

describe('F9 (round 3) — the client constraint mirror', () => {
  const numField = (extra: Record<string, unknown> = {}) =>
    [{ key: 'n', label: 'N', type: 'number' as const, required: true, ...extra }];

  it('mirrors min/max/step with the bound in the message values', () => {
    expect(validatePublicValues(numField({ min: 2 }), { n: '1' })).toEqual([{ name: 'n', key: 'errMin', values: { min: 2 } }]);
    expect(validatePublicValues(numField({ max: 10 }), { n: '11' })).toEqual([{ name: 'n', key: 'errMax', values: { max: 10 } }]);
    expect(validatePublicValues(numField({ step: 2, min: 0 }), { n: '3' })).toEqual([{ name: 'n', key: 'errStep', values: { step: 2 } }]);
  });

  it('accepts the float-representation case the server accepts (0.3 @ step 0.1)', () => {
    // Client and server MUST agree here, or the client blocks a submit the
    // server would take — the retry-futility honesty rule in reverse.
    expect(validatePublicValues(numField({ min: 0, step: 0.1 }), { n: '0.3' })).toEqual([]);
  });

  it('an unconstrained number field never gains a constraint error (negative control)', () => {
    expect(validatePublicValues(numField(), { n: '-999999' })).toEqual([]);
  });

  it('a non-numeric string fails as errNumber (the coercion is judgement-only)', () => {
    // Moved here from publicFormUpgrade.test.tsx (wave 8): through a real
    // <input type="number"> a non-numeric answer arrives as '' and only the
    // REQUIRED rule ever fired. The coercion must not turn 'two' into a number.
    expect(validatePublicValues(numField(), { n: 'two' })).toEqual([{ name: 'n', key: 'errNumber' }]);
  });

  it('per-field revalidation carries the same mirror (the touched-field path)', () => {
    expect(validatePublicField(numField({ min: 5 }), 'n', { n: '2' })).toMatchObject({ key: 'errMin' });
  });
});

// Campaign Studio FRM-01 — phone and date fields. Both validate as text in the engine;
// the format is judged by the local mirror of the server's rule (`fieldFormats.ts`, which
// a backend test runs against the server over one case table).
// Sabotage run (deriveFields.ts): dropping `formatErrors` from `validatePublicValues` reds
// the second case. The on-blur and empty-value cases have no sabotage run against them;
// the on-blur case did fail before `validatePublicField` learned the format check.
describe('FRM-01: phone and date fields', () => {
  const F: PublicFormField[] = [
    { key: 'phone', label: 'Phone', type: 'tel', required: false },
    { key: 'visit', label: 'Visit day', type: 'date', required: true },
  ];
  it('map onto the text kind', () => {
    expect(toDerivedFields(F).map((f) => [f.name, f.kind])).toEqual([['phone', 'text'], ['visit', 'text']]);
  });
  it('a good phone and date pass; a bad one is named at its field with its own message', () => {
    expect(validatePublicValues(F, { phone: '+1 (555) 010-0199', visit: '2026-12-18' })).toEqual([]);
    expect(validatePublicValues(F, { phone: 'call me', visit: '2026-02-30' })).toEqual([{ name: 'phone', key: 'errPhone' }, { name: 'visit', key: 'errDate' }]);
  });
  it('the on-blur check says the same as submit', () => {
    expect(validatePublicField(F, 'phone', { phone: '1234' })).toEqual({ name: 'phone', key: 'errPhone' });
    expect(validatePublicField(F, 'visit', { visit: '18/12/2026' })).toEqual({ name: 'visit', key: 'errDate' });
    expect(validatePublicField(F, 'phone', { phone: '12345' })).toBeUndefined();
  });
  it('an empty optional phone is fine; an empty required date is "required", not "enter a date"', () => {
    expect(validatePublicValues(F, { phone: '  ', visit: '' })).toEqual([{ name: 'visit', key: 'errRequired' }]);
  });
});
