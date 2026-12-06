/**
 * Issue 6237 (WCAG 1.3.5, Identify Input Purpose) — a form field may carry an
 * HTML autofill token from a closed list, so the public form can mark name,
 * organization or email for browser autofill.
 *
 * Red when: the sanitizer drops the token, accepts an unknown or a payment /
 * credential token, or keeps a token on a checkbox.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { createForm, getForm, FIELD_AUTOCOMPLETE_TOKENS } from '../src/features/forms/formsService.js';
import { OpenwopError } from '../src/types.js';

const base = { tenantId: 't-6237', orgId: 'o-6237', title: 'Contact', createdBy: 'u' };

describe('Issue 6237 — forms field autocomplete', () => {
  beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });
  afterAll(() => { __resetHostExtPersistence(); });

  it('persists an allowed token, clears an empty one, and drops it on a checkbox', async () => {
    const f = await createForm({ ...base, fields: [
      { key: 'name', label: 'Name', type: 'text', autocomplete: 'name' },
      { key: 'company', label: 'Company', type: 'text', autocomplete: 'organization' },
      { key: 'email', label: 'Email', type: 'email', autocomplete: 'email' },
      { key: 'country', label: 'Country', type: 'select', options: ['BR', 'US'], autocomplete: 'country-name' },
      { key: 'notes', label: 'Notes', type: 'textarea', autocomplete: '' },
      { key: 'agree', label: 'Agree', type: 'checkbox', autocomplete: 'email' },
    ] });
    const expected = ['name', 'organization', 'email', 'country-name', undefined, undefined];
    expect(f.fields.map((x) => x.autocomplete)).toEqual(expected);
    expect('autocomplete' in f.fields[4]!).toBe(false);
    expect('autocomplete' in f.fields[5]!).toBe(false);
    const stored = await getForm(base.tenantId, base.orgId, f.formId);
    expect(stored?.fields.map((x) => x.autocomplete)).toEqual(expected);
  });

  it('refuses an unknown token, and payment and credential tokens are not on the list', async () => {
    for (const bad of ['emial', 'cc-number', 'current-password', 'one-time-code']) {
      const err = await createForm({ ...base, fields: [{ key: 'x', label: 'X', type: 'text', autocomplete: bad }] })
        .then(() => null, (e: unknown) => e);
      expect(err, bad).toBeInstanceOf(OpenwopError);
      expect(err, bad).toMatchObject({ code: 'validation_error', httpStatus: 400, details: { field: 'x' } });
    }
    const tokens: readonly string[] = FIELD_AUTOCOMPLETE_TOKENS;
    expect(tokens.some((t) => t.startsWith('cc-') || t.includes('password') || t === 'one-time-code')).toBe(false);
  });
});
