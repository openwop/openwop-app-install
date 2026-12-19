/**
 * Campaign Studio FRM-01 (part) — `tel` and `date` are real form field types.
 *  - Both survive `sanitizeFields` (an unknown type is coerced to `text`).
 *  - A phone is an optional `+`, then digits with spaces, dots, hyphens and brackets,
 *    holding 5 to 15 digits. Shape only. Stored trimmed, as typed.
 *  - A date is a real calendar day written YYYY-MM-DD.
 *  - A bad value is a 400 naming the field, never stored and never coerced.
 *  - The React mirrors (`render/fieldFormats.ts`) agree with the server on every case
 *    below, so a visitor is not told to retry something the server always refuses.
 *
 * Sabotage witness, run together (formsService.ts): no digit-count check reds three
 * phone rows; no round-trip comparison in `isCalendarDate` reds four date rows; no
 * phone check in `validateValues` reds the refusal case. Dropping the types from
 * FIELD_TYPES was not run here (`form-cap-parity.test.ts` covers that list).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { createForm, isCalendarDate, isPhoneShaped, validateValues } from '../src/features/forms/formsService.js';
import { isCalendarDate as clientDate, isPhoneShaped as clientPhone } from '../../../frontend/react/src/features/forms/render/fieldFormats.js';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  initHostExtPersistence(await openStorage('memory://'));
});

const mk = (fields: unknown) => createForm({ tenantId: 'user:phone-date-test', orgId: 'org-phone-date', title: 'T', fields, createdBy: 'user:x' });

const PHONES: Array<[string, boolean]> = [
  ['+1 555 010 0199', true], ['(555) 010-0199', true], ['555.010.0199', true], ['12345', true], ['  +44 20 7946 0958  ', true],
  ['123456789012345', true],
  ['1234', false], ['1234567890123456', false], ['call me', false], ['555-CALL-NOW', false], ['+', false], ['++1 555 010 0199', false],
  ['1 555 010 0199 ext 4', false], ['555 010 0199;rm -rf', false], ['', false], ['5 5 5 5', false],
];
const DATES: Array<[string, boolean]> = [
  ['2026-12-18', true], ['2024-02-29', true], ['2000-02-29', true], ['0099-01-01', true], ['9999-12-31', true],
  ['2026-02-29', false], ['2026-02-30', false], ['1900-02-29', false], ['2026-13-01', false], ['2026-00-10', false], ['2026-04-31', false],
  ['2026-12-00', false], ['0000-01-01', false], ['12/18/2026', false], ['2026-12-18T00:00:00Z', false], ['2026-1-5', false], ['', false], ['tomorrow', false],
];

describe('FRM-01 — phone and date shapes (pure)', () => {
  it.each(PHONES)('phone %j → %s, and the client mirror agrees', (v, ok) => {
    expect(isPhoneShaped(v)).toBe(ok);
    expect(clientPhone(v)).toBe(ok);
  });
  it.each(DATES)('date %j → %s, and the client mirror agrees', (v, ok) => {
    expect(isCalendarDate(v)).toBe(ok);
    expect(clientDate(v)).toBe(ok);
  });
});

describe('FRM-01 — `tel` and `date` in a form', () => {
  const FIELDS = [{ key: 'phone', label: 'Phone', type: 'tel' }, { key: 'visit', label: 'Visit day', type: 'date', required: true }];

  it('SURVIVE sanitizeFields instead of coercing to text', async () => {
    expect((await mk(FIELDS)).fields.map((f) => [f.key, f.type, f.required])).toEqual([['phone', 'tel', false], ['visit', 'date', true]]);
  });

  it('a good submission stores the phone trimmed as typed and the date as written', async () => {
    const out = validateValues(await mk(FIELDS), { phone: '  +1 (555) 010-0199 ', visit: '2026-12-18' });
    expect(out).toEqual({ phone: '+1 (555) 010-0199', visit: '2026-12-18' });
  });

  it('refuses a bad phone or date with a 400 naming the field', async () => {
    const form = await mk(FIELDS);
    for (const [values, field, message] of [
      [{ phone: 'call me', visit: '2026-12-18' }, 'phone', 'Field `phone` MUST be a phone number.'],
      [{ phone: '+1 555 010 0199', visit: '2026-02-30' }, 'visit', 'Field `visit` MUST be a date written YYYY-MM-DD.'],
      [{ visit: '18/12/2026' }, 'visit', 'Field `visit` MUST be a date written YYYY-MM-DD.'],
    ] as const) {
      let caught: unknown;
      try { validateValues(form, values); } catch (e) { caught = e; }
      expect(caught, JSON.stringify(values)).toMatchObject({ message, httpStatus: 400, details: { field } });
    }
  });

  it('an optional phone left empty is omitted; a required date left empty is refused as required', async () => {
    const form = await mk(FIELDS);
    expect(validateValues(form, { phone: '   ', visit: '2026-12-18' })).toEqual({ visit: '2026-12-18' });
    expect(() => validateValues(form, { phone: '+1 555 010 0199' })).toThrow('Field `visit` is required.');
  });

  it('a non-string value is refused, not read as a phone or a date', async () => {
    const form = await mk(FIELDS);
    expect(() => validateValues(form, { phone: 5550100199, visit: '2026-12-18' })).toThrow('Field `phone` MUST be a string.');
    expect(() => validateValues(form, { visit: 20261218 })).toThrow('Field `visit` MUST be a string.');
  });
});
