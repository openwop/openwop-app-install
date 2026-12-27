/**
 * Forms feature SERVICE-layer coverage (ADR 0017) — fills the grade-code FEAT-4
 * gap: the existing `forms-route` / `forms-surface` tests exercise the HTTP
 * surface, but the pure service CRUD + tenant isolation invariants were never
 * unit-tested directly. This drives `formsService` against an in-memory sqlite
 * `DurableCollection` (no HTTP boot), asserting create/get/list/update/status/
 * delete round-trips, the validation guards, and that one tenant can never read
 * another's form (`getForm` tenant/org guard).
 *
 * `recordSubmission` no longer reaches into CRM at all (ADR 0330 — destination
 * effects run through the submission-sink seam, and no sink is registered in
 * this unit harness), so the whole file stays pure — no CRM dependency, no
 * network. Sink mechanics are covered in `forms-submission-sinks.test.ts`.
 *
 * Sabotage-witnessed (grade-tests w8, probes w8g1-svc-*): dropping the tenant half of
 * `getForm`'s guard, the org filter in `listForms`, the description trim, the
 * honeypot-key / duplicate-key refusals, the email shape, the required-checkbox-TRUE
 * rule, the per-tenant submission index, the published-only public resolver and the
 * `updatedAt` bump each turn a case red. Ordering cases step a FAKE `Date` so ties
 * cannot hide the order (clock-shift safe: absolute dates).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { OpenwopError } from '../src/types.js';
import {
  createForm,
  getForm,
  listForms,
  updateForm,
  setFormStatus,
  deleteForm,
  getPublishedForm,
  listSubmissions,
  validateValues,
  recordSubmission,
  __resetFormsStore,
  type FormDef,
} from '../src/features/forms/formsService.js';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const ORG = 'org-1';
const USER = 'user-1';

async function make(tenantId: string, orgId = ORG, title = 'Contact us'): Promise<FormDef> {
  return createForm({
    tenantId,
    orgId,
    title,
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'email', label: 'Email', type: 'email', required: true },
    ],
    createdBy: USER,
  });
}

describe('formsService (service layer, in-memory durable)', () => {
  beforeEach(async () => {
    initHostExtPersistence(openSqliteStorage(':memory:'));
    await __resetFormsStore();
  });

  it('createForm → getForm round-trips the definition (default draft status)', async () => {
    const form = await make(TENANT_A);
    expect(form.formId).toMatch(/^form:/);
    expect(form.status).toBe('draft');
    expect(form.tenantId).toBe(TENANT_A);
    expect(form.fields).toHaveLength(2);

    const got = await getForm(TENANT_A, ORG, form.formId);
    expect(got).not.toBeNull();
    expect(got!.formId).toBe(form.formId);
    expect(got!.title).toBe('Contact us');
  });

  // UX_UPGRADE-forms F-G1 — per-field help text.
  it('round-trips a field `description`, bounds it, and CLEARS a whitespace-only one', async () => {
    const long = 'x'.repeat(400);
    const form = await createForm({
      tenantId: TENANT_A, orgId: ORG, title: 'Help text', createdBy: USER,
      fields: [
        { key: 'name', label: 'Name', type: 'text', required: true, description: '  As it appears on your ID.  ' },
        { key: 'note', label: 'Note', type: 'textarea', required: false, description: '   ' },
        { key: 'bio', label: 'Bio', type: 'textarea', required: false, description: long },
      ],
    });

    // Trimmed, not merely stored.
    expect(form.fields[0]!.description).toBe('As it appears on your ID.');
    // Whitespace-only clears — a blank help slot would render an empty line.
    expect(form.fields[1]!.description).toBeUndefined();
    // Bounded like every other authored string.
    expect(form.fields[2]!.description!.length).toBe(300);

    // …and it survives the store round-trip, not just the sanitize call.
    const got = await getForm(TENANT_A, ORG, form.formId);
    expect(got!.fields[0]!.description).toBe('As it appears on your ID.');
  });

  it('listForms returns only the (tenant, org) slice, newest first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const f1 = await make(TENANT_A, ORG, 'First');
      vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
      const f2 = await make(TENANT_A, ORG, 'Second');
      await make(TENANT_A, 'org-other', 'Other org'); // same tenant, different org
      await make(TENANT_B, ORG, 'Other tenant'); // different tenant

      const list = await listForms(TENANT_A, ORG);
      expect(list.map((f) => f.formId)).toEqual([f2.formId, f1.formId]); // the slice, newest first
      expect(list.every((f) => f.tenantId === TENANT_A && f.orgId === ORG)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tenant isolation: tenant B cannot read tenant A\'s form', async () => {
    const a = await make(TENANT_A);
    expect(await getForm(TENANT_B, ORG, a.formId)).toBeNull();
    // wrong org within the same tenant is also denied
    expect(await getForm(TENANT_A, 'org-other', a.formId)).toBeNull();
    expect(await listForms(TENANT_B, ORG)).toHaveLength(0);
  });

  it('updateForm patches title/fields and bumps updatedAt; returns null for foreign tenant', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let a: FormDef;
    let updated: FormDef | null;
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      a = await make(TENANT_A);
      vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
      updated = await updateForm(TENANT_A, ORG, a.formId, {
        title: 'Renamed',
        fields: [{ key: 'q1', label: 'Q1', type: 'textarea', required: false }],
      });
    } finally {
      vi.useRealTimers();
    }
    expect(updated).not.toBeNull();
    expect(updated!.updatedAt).toBe('2026-01-01T00:00:01.000Z');
    expect(updated!.createdAt).toBe(a.createdAt);
    expect(updated!.title).toBe('Renamed');
    expect(updated!.fields).toHaveLength(1);
    expect(updated!.fields[0].key).toBe('q1');

    // tenant B cannot update tenant A's form
    expect(await updateForm(TENANT_B, ORG, a.formId, { title: 'hijack' })).toBeNull();
    const reread = await getForm(TENANT_A, ORG, a.formId);
    expect(reread!.title).toBe('Renamed');
  });

  it('setFormStatus publishes and gates getPublishedForm', async () => {
    const a = await make(TENANT_A);
    expect(await getPublishedForm(a.formId)).toBeNull(); // draft is not public

    const published = await setFormStatus(TENANT_A, ORG, a.formId, 'published');
    expect(published!.status).toBe('published');
    const pub = await getPublishedForm(a.formId);
    expect(pub).not.toBeNull();
    expect(pub!.formId).toBe(a.formId);
  });

  it('deleteForm removes the row and is idempotent / tenant-guarded', async () => {
    const a = await make(TENANT_A);
    // tenant B delete is a no-op (foreign)
    expect(await deleteForm(TENANT_B, ORG, a.formId)).toBe(false);
    expect(await getForm(TENANT_A, ORG, a.formId)).not.toBeNull();

    expect(await deleteForm(TENANT_A, ORG, a.formId)).toBe(true);
    expect(await getForm(TENANT_A, ORG, a.formId)).toBeNull();
    expect(await deleteForm(TENANT_A, ORG, a.formId)).toBe(false); // already gone
  });

  it('createForm rejects duplicate field keys and reserved honeypot key', async () => {
    await expect(
      createForm({
        tenantId: TENANT_A,
        orgId: ORG,
        title: 'Bad',
        fields: [
          { key: 'dup', label: 'A', type: 'text', required: false },
          { key: 'dup', label: 'B', type: 'text', required: false },
        ],
        createdBy: USER,
      }),
    ).rejects.toMatchObject({ httpStatus: 400, details: { field: 'dup' } });

    await expect(
      createForm({
        tenantId: TENANT_A,
        orgId: ORG,
        title: 'Bad2',
        fields: [{ key: '_hp_ref', label: 'Honeypot', type: 'text', required: false }],
        createdBy: USER,
      }),
    ).rejects.toMatchObject({ httpStatus: 400, details: { field: '_hp_ref' } });
  });

  it('validateValues enforces required + email shape and returns the cleaned map', async () => {
    const form = await make(TENANT_A);
    expect(() => validateValues(form, { name: 'Ada' })).toThrow(OpenwopError); // email required
    expect(() => validateValues(form, { name: 'Ada', email: 'not-an-email' })).toThrow(OpenwopError);
    const clean = validateValues(form, { name: 'Ada', email: 'ada@example.com' });
    expect(clean).toEqual({ name: 'Ada', email: 'ada@example.com' });
  });

  it('recordSubmission (createToContact:false) appends a submission scoped to the form', async () => {
    const form = await make(TENANT_A);
    const values = validateValues(form, { name: 'Ada', email: 'ada@example.com' });
    const sub = await recordSubmission(form, values, {});
    expect(sub.submissionId).toMatch(/^sub:/);
    expect(sub.contactId).toBeUndefined();
    expect(sub.error).toBeUndefined(); // no sinks registered ⇒ no markers
    expect(sub.formId).toBe(form.formId);

    const subs = await listSubmissions(TENANT_A, ORG, form.formId);
    expect(subs).toHaveLength(1);
    expect(subs[0].values).toEqual({ name: 'Ada', email: 'ada@example.com' });
    // tenant B sees nothing
    expect(await listSubmissions(TENANT_B, ORG, form.formId)).toHaveLength(0);
  });

  // Grade pass 2026-07-10 (FORMS-2): the reads go through the GOV-1 tenant
  // index (listForTenantIndexed) — a two-tenant probe proves the index slice
  // doesn't bleed across tenants (and never regresses back to a full scan).
  it('submissions read via the tenant index — no cross-tenant bleed at volume', async () => {
    const fa = await make(TENANT_A);
    const fb = await make(TENANT_B);
    for (let i = 0; i < 5; i++) await recordSubmission(fa, validateValues(fa, { name: `A${i}`, email: `a${i}@x.test` }), {});
    for (let i = 0; i < 3; i++) await recordSubmission(fb, validateValues(fb, { name: `B${i}`, email: `b${i}@x.test` }), {});
    expect(await listSubmissions(TENANT_A, ORG, fa.formId)).toHaveLength(5);
    expect(await listSubmissions(TENANT_B, ORG, fb.formId)).toHaveLength(3);
    // A's form id queried under B's tenant yields nothing (index is per-tenant).
    expect(await listSubmissions(TENANT_B, ORG, fa.formId)).toHaveLength(0);
  });
});

describe('R2 F4 — a required checkbox must be TRUE (consent semantics)', () => {
  beforeEach(async () => {
    initHostExtPersistence(openSqliteStorage(':memory:'));
    await __resetFormsStore();
  });

  it('check-then-uncheck (false) fails required; true passes; optional false records false', async () => {
    const form = await createForm({
      tenantId: TENANT_A, orgId: ORG, title: 'Consent', createdBy: 'u1',
      fields: [
        { key: 'agree', label: 'I agree', type: 'checkbox', required: true },
        { key: 'news', label: 'Newsletter', type: 'checkbox', required: false },
      ],
    });

    // The void-consent shape: present but false.
    expect(() => validateValues(form, { agree: false })).toThrow(/required/);
    expect(() => validateValues(form, { agree: 'true', news: false }))
      .not.toThrow();
    const out = validateValues(form, { agree: true, news: false });
    expect(out.agree).toBe(true);
    expect(out.news).toBe(false); // an OPTIONAL checkbox still records an explicit no
  });
});

describe('ADR 1323 D1 — multiple choice, hidden fields, the radio look and the author\'s error text', () => {
  beforeEach(async () => {
    initHostExtPersistence(openSqliteStorage(':memory:'));
    await __resetFormsStore();
  });
  const build = (fields: unknown[]) => createForm({ tenantId: TENANT_A, orgId: ORG, title: 'Kinds', createdBy: USER, fields: fields as FormDef['fields'] });
  const refusal = async (fields: unknown[]) => {
    try { await build(fields); } catch (e) { return [(e as OpenwopError).httpStatus, (e as OpenwopError).details?.reason]; }
    return 'saved';
  };

  it('saves each new setting only where it means something, and refuses the rest by name', async () => {
    const f = await build([
      { key: 'topics', label: 'Topics', type: 'multiselect', required: true, options: ['Pricing', 'Support', 'Pricing', 'Demo'] },
      { key: 'size', label: 'Size', type: 'select', required: false, options: ['S', 'M'], display: 'radio', errorMessage: '  Pick a size.  ' },
      { key: 'campaign', label: 'Campaign', type: 'hidden', required: false, hidden: { param: 'utm_campaign', value: 'none' } },
    ]);
    expect(f.fields.map((x) => [x.key, x.type, x.options ?? null, x.display ?? null, x.hidden ?? null, x.errorMessage ?? null])).toEqual([
      ['topics', 'multiselect', ['Pricing', 'Support', 'Demo'], null, null, null],
      ['size', 'select', ['S', 'M'], 'radio', null, 'Pick a size.'],
      ['campaign', 'hidden', null, null, { param: 'utm_campaign', value: 'none' }, null],
    ]);
    expect(await refusal([{ key: 'a', label: 'A', type: 'multiselect', required: false, options: [] }])).toEqual([400, 'no_options']);
    expect(await refusal([{ key: 'a', label: 'A', type: 'text', required: false, display: 'radio' }])).toEqual([400, 'display']);
    expect(await refusal([{ key: 'a', label: 'A', type: 'select', required: false, options: ['x'], display: 'tiles' }])).toEqual([400, 'display']);
    expect(await refusal([{ key: 'a', label: 'A', type: 'text', required: false, errorMessage: 'x'.repeat(201) }])).toEqual([400, 'too_long']);
    const hid = { key: 'h', label: 'H', type: 'hidden' };
    expect(await refusal([{ ...hid, required: true, hidden: { param: 'ref' } }])).toEqual([400, 'hidden_required']);
    expect(await refusal([{ key: 'q', label: 'Q', type: 'text', required: false }, { ...hid, required: false, hidden: { param: 'ref' }, when: { type: 'truthy', left: 'fields.q' } }])).toEqual([400, 'hidden_conditional']);
    expect(await refusal([{ ...hid, required: false, hidden: { param: 'ref' }, sensitivity: 'health' }])).toEqual([400, 'hidden_sensitive']);
    expect(await refusal([{ ...hid, required: false, hidden: { param: 'E-Mail' } }])).toEqual([400, 'hidden_param_personal']);
    expect(await refusal([{ ...hid, required: false, hidden: { param: 'phone_number' } }])).toEqual([400, 'hidden_param_personal']);
    expect(await refusal([{ ...hid, required: false, hidden: { param: 'a b' } }])).toEqual([400, 'hidden_param']);
    expect(await refusal([{ ...hid, required: false, hidden: {} }])).toEqual([400, 'hidden_source']);
  });

  it('a multiple-choice answer keeps declared options once each, in option order; required means at least one', async () => {
    const f = await build([
      { key: 'topics', label: 'Topics', type: 'multiselect', required: true, options: ['Pricing', 'Support', 'Demo'] },
      { key: 'extras', label: 'Extras', type: 'multiselect', required: false, options: ['Gift wrap', 'Card'] },
    ]);
    expect(validateValues(f, { topics: ['Demo', 'Pricing', 'Demo'] })).toEqual({ topics: ['Pricing', 'Demo'] });
    expect(validateValues(f, { topics: 'Support', extras: [] })).toEqual({ topics: ['Support'] });
    expect(() => validateValues(f, { topics: [] })).toThrow(/required/);
    expect(() => validateValues(f, {})).toThrow(/required/);
    expect(() => validateValues(f, { topics: ['Pricing', 'Refunds'] })).toThrow(/not an allowed option/);
    expect(() => validateValues(f, { topics: ['Pricing', 7] })).toThrow(/list of options/);
    expect(() => validateValues(f, { topics: { 0: 'Pricing' } })).toThrow(/list of options/);
  });

  it('a hidden field stores the link text, falls back to its fixed value, and a fixed-only one cannot be replaced by a post', async () => {
    const f = await build([
      { key: 'name', label: 'Name', type: 'text', required: false },
      { key: 'campaign', label: 'Campaign', type: 'hidden', required: false, hidden: { param: 'utm_campaign', value: 'direct' } },
      { key: 'source', label: 'Source', type: 'hidden', required: false, hidden: { value: 'spring-fair' } },
      { key: 'ref', label: 'Ref', type: 'hidden', required: false, hidden: { param: 'ref' } },
    ]);
    expect(validateValues(f, { campaign: '  launch  ', source: 'forged', ref: 'partner-9' })).toEqual({ campaign: 'launch', source: 'spring-fair', ref: 'partner-9' });
    expect(validateValues(f, {})).toEqual({ campaign: 'direct', source: 'spring-fair' });
    expect(() => validateValues(f, { ref: 'x'.repeat(5001) })).toThrow(/too long/);
    expect(() => validateValues(f, { ref: ['a'] })).toThrow(/MUST be a string/);
  });

  it('a condition on a multiple-choice answer uses contains, so a later question appears only for that option', async () => {
    const f = await build([
      { key: 'topics', label: 'Topics', type: 'multiselect', required: true, options: ['Pricing', 'Support'] },
      { key: 'budget', label: 'Budget', type: 'text', required: true, when: { type: 'contains', left: 'fields.topics', right: 'Pricing' } },
    ]);
    expect(() => validateValues(f, { topics: ['Support', 'Pricing'] })).toThrow(/budget.*required/);
    expect(validateValues(f, { topics: ['Support'], budget: 'ignored' })).toEqual({ topics: ['Support'] });
  });

  it('erasure and export find an email inside a multiple-choice answer, and the eraser replaces the whole answer', async () => {
    const f = await build([{ key: 'copy', label: 'Copy to', type: 'multiselect', required: true, options: ['ana@example.test', 'team@example.test'] }]);
    const sub = await recordSubmission(f, validateValues(f, { copy: ['team@example.test', 'ana@example.test'] }), {});
    const { eraseFormsSubject, exportFormsSubject } = await import('../src/features/forms/erasure.js');
    const exported = await exportFormsSubject(TENANT_A, 'ANA@example.test');
    expect(JSON.stringify(exported)).toContain(sub.submissionId);
    expect(await eraseFormsSubject(TENANT_A, ' Ana@Example.test ')).toEqual({ rowsTouched: 1 });
    const [after] = await listSubmissions(TENANT_A, ORG, f.formId);
    expect(after?.values).toEqual({ copy: 'erased:subject' });
  });
});
