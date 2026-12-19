/**
 * ADR 0558 — the multi-page forms floor, server half (P1).
 *
 * A `pageBreak` row in the EXISTING field list opens a step; its optional
 * `when` (the ADR 0808 grammar, one condition) decides whether that step is
 * shown. The server owns the rules, so a hand-made POST is held to them too:
 *
 *  - a break is a marker: never required, never a value, never mappable;
 *  - it counts toward the 50-row cap (user decision 2026-12-19);
 *  - a step is never empty, and a condition never names a break;
 *  - a value for a field in a step the answers SKIP is REFUSED with a typed,
 *    explained error (user decision 2026-12-19), not dropped;
 *  - the stored values never carry a break key, so the inbox, the CSV export
 *    and the agent read tools (all of which walk `submission.values`) are
 *    unchanged by the marker.
 *
 * Red when: `pageBreak` leaves `FIELD_TYPES`; the skip check in
 * `validateValues` is removed or turned into a silent drop; a break keeps
 * `required`/`options`; the empty-step or MAX_FIELDS checks go; the public
 * submit route stops going through `validateValues`.
 *
 * unique-kill: backend/typescript/src/features/forms/formsService.ts — validateValues drops a skipped step's value silently instead of refusing it
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { fieldVisibility, visibleFieldKeys } from '../src/host/formFieldConditions.js';
import {
  createForm, listSubmissions, updateForm, validateValues, FIELD_TYPES, isPageBreak,
  type FormDef, type FormField,
} from '../src/features/forms/formsService.js';
import { OpenwopError } from '../src/types.js';

const NAME: FormField = { key: 'name', label: 'Name', type: 'text', required: true };
const KIND: FormField = { key: 'kind', label: 'Kind', type: 'select', required: true, options: ['person', 'company'] };
const STEP_CO: FormField = { key: 'step_company', label: 'Company details', type: 'pageBreak', required: false, when: { type: 'equals', left: 'fields.kind', right: 'company' } };
const COMPANY: FormField = { key: 'company', label: 'Company', type: 'text', required: true };
const VAT: FormField = { key: 'vat', label: 'VAT number', type: 'text', required: false };
const STEP_END: FormField = { key: 'step_end', label: 'Anything else', type: 'pageBreak', required: false };
const NOTES: FormField = { key: 'notes', label: 'Notes', type: 'textarea', required: false };
const FIELDS = [NAME, KIND, STEP_CO, COMPANY, VAT, STEP_END, NOTES];

const form = (fields: FormField[] = FIELDS): FormDef => ({
  formId: 'f-0558', tenantId: 't-0558', orgId: 'o-0558', title: 'Signup', status: 'published', fields,
  createToContact: false, createdBy: 'u', createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z',
});

function errOf(fn: () => unknown): OpenwopError {
  try { fn(); } catch (e) { if (e instanceof OpenwopError) return e; throw e; }
  throw new Error('expected an OpenwopError');
}

let BASE = '';
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'forms']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 120_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 0558 P1 — the catalog and the marker', () => {
  it('pageBreak is in the closed catalog, and is recognised as a marker', () => {
    expect(FIELD_TYPES).toContain('pageBreak');
    expect(isPageBreak(STEP_CO)).toBe(true);
    expect(isPageBreak(NAME)).toBe(false);
  });

  it('a break keeps only its step name and condition: never required, no options, no help, no autofill', async () => {
    const f = await createForm({ tenantId: 't-0558', orgId: 'o-0558', title: 'S', createdBy: 'u', fields: [
      NAME,
      { key: 'step2', label: '  Step two  ', type: 'pageBreak', required: true, options: ['x'], description: 'help', sensitivity: 'health', autocomplete: 'name', when: { type: 'truthy', left: 'fields.name' } },
      NOTES,
    ] });
    expect(f.fields[1]).toEqual({ key: 'step2', label: 'Step two', type: 'pageBreak', required: false, when: { type: 'truthy', left: 'fields.name' } });
  });

  it('a break counts toward the 50-row cap (user decision 2026-12-19)', async () => {
    const data = (n: number): FormField[] => Array.from({ length: n }, (_, i) => ({ key: `q${i}`, label: `Q${i}`, type: 'text', required: false }));
    const fifty = [...data(25), { key: 'brk', label: 'Two', type: 'pageBreak', required: false }, ...data(24).map((f) => ({ ...f, key: `r${f.key}` }))];
    expect(fifty).toHaveLength(50);
    await expect(createForm({ tenantId: 't-0558', orgId: 'o-0558', title: 'Cap', createdBy: 'u', fields: fifty })).resolves.toBeTruthy();
    const fiftyOne = [...fifty, { key: 'one_more', label: 'One more', type: 'text', required: false }];
    await expect(createForm({ tenantId: 't-0558', orgId: 'o-0558', title: 'Cap', createdBy: 'u', fields: fiftyOne })).rejects.toThrow(/at most 50 fields/);
  });

  it('refuses a step with no question: a trailing break, or two breaks in a row', async () => {
    const make = (fields: FormField[]) => createForm({ tenantId: 't-0558', orgId: 'o-0558', title: 'E', createdBy: 'u', fields });
    await expect(make([NAME, STEP_END])).rejects.toMatchObject({ details: { reason: 'empty_step', field: 'step_end' } });
    await expect(make([NAME, { ...STEP_END, key: 'a' }, STEP_END, NOTES])).rejects.toMatchObject({ details: { reason: 'empty_step', field: 'a' } });
    // A break FIRST names step one, and is fine.
    await expect(make([{ ...STEP_END, key: 'intro', label: 'About you' }, NAME])).resolves.toBeTruthy();
  });

  it('a condition names an earlier DATA field: never a break, never a later field', async () => {
    const make = (fields: FormField[]) => createForm({ tenantId: 't-0558', orgId: 'o-0558', title: 'W', createdBy: 'u', fields });
    await expect(make([NAME, STEP_END, { ...NOTES, when: { type: 'truthy', left: 'fields.step_end' } }]))
      .rejects.toMatchObject({ details: { reason: 'when_names_page_break' } });
    await expect(make([NAME, STEP_END, NOTES, { ...STEP_CO, when: { type: 'truthy', left: 'fields.step_end' } }, COMPANY]))
      .rejects.toMatchObject({ details: { reason: 'when_names_page_break' } });
    await expect(make([NAME, { ...STEP_CO, when: { type: 'equals', left: 'fields.kind', right: 'company' } }, COMPANY, KIND]))
      .rejects.toThrow(/earlier field/);
  });

  it('a break is never a mappable value: the intake binding cannot name one', async () => {
    const f = await createForm({ tenantId: 't-0558', orgId: 'o-0558', title: 'I', createdBy: 'u', fields: FIELDS });
    await expect(updateForm('t-0558', 'o-0558', f.formId, { intakeBinding: { listId: 'list-1', titleField: 'step_company' } }))
      .rejects.toThrow(/must name a form field/);
  });
});

describe('ADR 0558 P1 — server-side skip, re-evaluated at submit', () => {
  it('the skipped step is neither visible nor required', () => {
    const { visible, skipped } = fieldVisibility(FIELDS, { name: 'Ana', kind: 'person' });
    expect([...visible]).toEqual(['name', 'kind', 'notes']);
    expect([...skipped]).toEqual([['company', 'step_company'], ['vat', 'step_company']]);
    expect(validateValues(form(), { name: 'Ana', kind: 'person' })).toEqual({ name: 'Ana', kind: 'person' });
  });

  it('a value for a skipped step is REFUSED with a typed error naming the step, never dropped', () => {
    const e = errOf(() => validateValues(form(), { name: 'Ana', kind: 'person', company: 'Smuggled Ltd' }));
    expect(e.code).toBe('validation_error');
    expect(e.httpStatus).toBe(400);
    expect(e.details).toMatchObject({ field: 'company', reason: 'step_skipped', step: 'step_company' });
    expect(e.message).toContain('Company details');
    // An empty or unticked value is not an answer, so it is not a smuggle.
    expect(validateValues(form(), { name: 'Ana', kind: 'person', company: '  ', vat: '' })).toEqual({ name: 'Ana', kind: 'person' });
  });

  it('a shown step is validated as before, and a break key posted as a value is never stored', () => {
    expect(() => validateValues(form(), { name: 'Ana', kind: 'company' })).toThrow(/company/);
    const out = validateValues(form(), { name: 'Ana', kind: 'company', company: 'Acme', step_company: 'x', step_end: 'y', notes: 'hi' });
    expect(out).toEqual({ name: 'Ana', kind: 'company', company: 'Acme', notes: 'hi' });
  });

  it('a field hidden by its OWN condition inside a shown step is still dropped (ADR 0808 unchanged)', () => {
    const vatWhen: FormField = { ...VAT, when: { type: 'truthy', left: 'fields.company' } };
    const out = validateValues(form([NAME, KIND, STEP_CO, COMPANY, vatWhen]), { name: 'A', kind: 'company', company: 'Acme', vat: 'EU1' });
    expect(out).toMatchObject({ vat: 'EU1' });
    const steps = [NAME, KIND, STEP_CO, { ...COMPANY, required: false }, vatWhen];
    expect(validateValues(form(steps), { name: 'A', kind: 'company', vat: 'EU1' })).toEqual({ name: 'A', kind: 'company' });
  });

  it('a field in a skipped step cannot reveal a later step', () => {
    const later: FormField = { key: 'step_vat', label: 'VAT', type: 'pageBreak', required: false, when: { type: 'truthy', left: 'fields.company' } };
    const fields = [NAME, KIND, STEP_CO, COMPANY, later, VAT];
    expect([...visibleFieldKeys(fields, { name: 'A', kind: 'person', company: 'X' })]).toEqual(['name', 'kind']);
    expect(fieldVisibility(fields, { name: 'A', kind: 'person' }).skipped.get('vat')).toBe('step_vat');
  });
});

describe('ADR 0558 P1 — end to end over the public submit route', () => {
  it('renders the break rows, refuses a smuggled skipped-step value with its reason, and stores only data keys', async () => {
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const h = res.headers as { getSetCookie?: () => string[] };
      for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    expect((await call('POST', '/host/openwop-app/test/login', { email: `f0558-${Date.now()}@acme.test` })).status).toBe(201);
    const orgId = (await call('POST', '/host/openwop-app/orgs', { name: 'Acme' })).body.orgId as string;
    const created = await call('POST', `/host/openwop-app/forms/orgs/${encodeURIComponent(orgId)}/forms`, { title: 'Signup', fields: FIELDS });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const formId = created.body.formId as string;
    const tenantId = created.body.tenantId as string;
    expect((await call('PATCH', `/host/openwop-app/forms/orgs/${encodeURIComponent(orgId)}/forms/${encodeURIComponent(formId)}/status`, { status: 'published' })).status).toBe(200);

    cookie = ''; // the public half is anonymous
    const render = await call('GET', `/host/openwop-app/public-forms/${encodeURIComponent(formId)}`);
    expect(render.status).toBe(200);
    expect((render.body.fields as FormField[]).filter((f) => f.type === 'pageBreak').map((f) => f.key)).toEqual(['step_company', 'step_end']);

    const smuggled = await call('POST', `/host/openwop-app/public-forms/${encodeURIComponent(formId)}/submit`, { values: { name: 'Ana', kind: 'person', company: 'Smuggled Ltd' } });
    expect(smuggled.status).toBe(400);
    expect(JSON.stringify(smuggled.body)).toContain('step_skipped');

    const ok = await call('POST', `/host/openwop-app/public-forms/${encodeURIComponent(formId)}/submit`, { values: { name: 'Ana', kind: 'company', company: 'Acme', notes: 'hi' } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const rows = await listSubmissions(tenantId, orgId, formId);
    expect(rows).toHaveLength(1);
    // The walkers (inbox, CSV, agent list-submissions) read these values: no marker in them.
    expect(rows[0]!.values).toEqual({ name: 'Ana', kind: 'company', company: 'Acme', notes: 'hi' });
  });
});
