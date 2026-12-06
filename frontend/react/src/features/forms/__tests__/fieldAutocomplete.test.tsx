/**
 * Issue 6237 (WCAG 1.3.5, Identify Input Purpose) — an authored autofill token
 * reaches the public form's control as its `autocomplete` attribute, so a
 * browser can fill name, organization or email. A field without one carries none.
 *
 * Red when: the renderer drops the `autoComplete` spread, or puts it on a
 * wrapper instead of the control.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PublicFormRenderer } from '../render/PublicFormRenderer.js';
import type { PublicFormField } from '../render/deriveFields.js';

const schema = (fields: PublicFormField[]): { formId: string; title: string; fields: PublicFormField[]; honeypotField: string; submitMessage: string } =>
  ({ formId: 'form:a', title: 'Contact', fields, honeypotField: '_hp_ref', submitMessage: 'Thanks.' });
const serve = (body: ReturnType<typeof schema>): void => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })));
};

describe('Issue 6237 — forms autofill purpose reaches the control', () => {
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

  it('sets autocomplete on each authored control and on no other', async () => {
    serve(schema([
      { key: 'full', label: 'Your name', type: 'text', required: false, autocomplete: 'name' },
      { key: 'company', label: 'Company', type: 'text', required: false, autocomplete: 'organization' },
      { key: 'mail', label: 'Email', type: 'email', required: false, autocomplete: 'email' },
      { key: 'notes', label: 'Notes', type: 'textarea', required: false },
    ]));
    render(<PublicFormRenderer formId="form:a" />);
    await screen.findByText('Contact');
    const full = screen.getByLabelText(/Your name/);
    expect(full.tagName).toBe('INPUT');
    expect(full.getAttribute('autocomplete')).toBe('name');
    expect(screen.getByLabelText(/Company/).getAttribute('autocomplete')).toBe('organization');
    expect(screen.getByLabelText(/Email/).getAttribute('autocomplete')).toBe('email');
    expect(screen.getByLabelText(/Notes/).hasAttribute('autocomplete')).toBe(false);
  });
});
