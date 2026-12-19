/**
 * ADR 0558 — the multi-page forms floor, client half (P2 renderer, P3 builder
 * walkers). The model is a `pageBreak` row in the existing field list.
 *
 * Red when: `formSteps` stops skipping a step whose break condition fails; the
 * renderer validates the whole form on Next (or nothing); Back drops answers;
 * a skipped step's value is sent; focus does not move to the step heading or
 * the heading stops carrying the progress; the resume forgets the step; a page
 * break gets a CSV column; a form with no break grows a progress bar or a Next.
 *
 * unique-kill: frontend/react/src/lib/formVisibility.ts — formSteps stops skipping a step whose break condition fails
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PublicFormRenderer } from '../render/PublicFormRenderer.js';
import { formSteps, visibleFields, toDerivedFields, validatePublicValues, type PublicFormField } from '../render/deriveFields.js';

const FIELDS: PublicFormField[] = [
  { key: 'name', label: 'Name', type: 'text', required: true },
  { key: 'kind', label: 'Kind', type: 'select', required: true, options: ['person', 'company'] },
  { key: 'step_co', label: 'Company details', type: 'pageBreak', required: false, when: { type: 'equals', left: 'fields.kind', right: 'company' } },
  { key: 'company', label: 'Company', type: 'text', required: true },
  { key: 'step_end', label: 'Anything else', type: 'pageBreak', required: false },
  { key: 'notes', label: 'Notes', type: 'textarea', required: false },
];
const SCHEMA = { formId: 'form:mp', title: 'Signup', fields: FIELDS, honeypotField: '_hp_ref' };

const ok = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function mockFetch(schema: unknown, onPost: (body: Record<string, unknown>) => void = () => {}): void {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === 'POST') { onPost(JSON.parse(String(init.body)) as Record<string, unknown>); return ok({ ok: true, submissionId: 'sub:1' }, 201); }
    return ok(schema);
  }));
}
/** Let the rAF-scheduled focus move run. */
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

describe('ADR 0558 — formSteps (the client mirror of the server rule)', () => {
  it('partitions at each break, skips a step whose condition fails, and never returns a break as a field', () => {
    const person = formSteps(FIELDS, { kind: 'person' });
    expect(person.map((s) => [s.brk?.key, s.fields.map((f) => f.key)])).toEqual([[undefined, ['name', 'kind']], ['step_end', ['notes']]]);
    const company = formSteps(FIELDS, { kind: 'company' });
    expect(company.map((s) => s.brk?.key)).toEqual([undefined, 'step_co', 'step_end']);
    expect(visibleFields(FIELDS, { kind: 'person', company: 'X' }).map((f) => f.key)).toEqual(['name', 'kind', 'notes']);
    // A form with no break is one step, unchanged.
    expect(formSteps(FIELDS.filter((f) => f.type !== 'pageBreak'), {})).toHaveLength(1);
    // A break is never handed to the validation engine.
    expect(toDerivedFields(FIELDS).map((f) => f.name)).not.toContain('step_co');
    expect(validatePublicValues(FIELDS, { name: 'A', kind: 'person', company: 'x', notes: '' })).toEqual([]);
  });
});

describe('ADR 0558 — the public renderer walks the steps', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

  it('Next validates only the current step, Back keeps answers, a skipped step is never shown or sent', async () => {
    let posted: Record<string, unknown> = {};
    mockFetch(SCHEMA, (b) => { posted = b; });
    render(<PublicFormRenderer formId="form:mp" />);
    await screen.findByText('Signup');

    // Step 1 of 2 (the company step is skipped until kind = company).
    expect(screen.getByRole('heading', { name: 'Step 1 of 2' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByLabelText(/Notes/)).toBeNull();

    // Next with the step invalid: stays, names the error of THIS step only.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('heading', { name: 'Step 1 of 2' })).toBeTruthy();
    expect(screen.getAllByText('This field is required.').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByLabelText(/Kind/), { target: { value: 'company' } });
    // Choosing "company" un-skips the company step: now 3 steps.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await frame();
    const h2 = screen.getByRole('heading', { name: 'Step 2 of 3: Company details' });
    expect(document.activeElement).toBe(h2); // focus moves to the step heading
    fireEvent.change(screen.getByLabelText(/Company/), { target: { value: 'Acme' } });

    // Back preserves both steps' answers.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await frame();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Step 1 of 3' }));
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe('Ana');

    // Change the answer that controls the company step: it is skipped again,
    // and its stale value must not ride the submit.
    fireEvent.change(screen.getByLabelText(/Kind/), { target: { value: 'person' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await frame();
    expect(screen.getByRole('heading', { name: 'Step 2 of 2: Anything else' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Notes/), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(posted.values).toBeTruthy());
    expect(posted.values).toEqual({ name: 'Ana', kind: 'person', notes: 'hi', _hp_ref: '' });
  });

  it('resumes on the step the visitor left', async () => {
    mockFetch(SCHEMA);
    const first = render(<PublicFormRenderer formId="form:mp" />);
    await screen.findByText('Signup');
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByLabelText(/Kind/), { target: { value: 'person' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await frame();
    expect(screen.getByRole('heading', { name: 'Step 2 of 2: Anything else' })).toBeTruthy();
    first.unmount();

    render(<PublicFormRenderer formId="form:mp" />);
    expect(await screen.findByRole('heading', { name: 'Step 2 of 2: Anything else' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe('Ana');
  });

  it('a form with no page break renders exactly as before: no progress, no Back, no Next', async () => {
    mockFetch({ ...SCHEMA, fields: FIELDS.filter((f) => f.type !== 'pageBreak') });
    const { container } = render(<PublicFormRenderer formId="form:mp" />);
    await screen.findByText('Signup');
    expect(container.querySelector('.form-steps')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Submit' })).toBeTruthy();
    expect(screen.getByLabelText(/Company/)).toBeTruthy();
  });
});
