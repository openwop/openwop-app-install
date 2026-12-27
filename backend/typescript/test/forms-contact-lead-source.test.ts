/**
 * Campaign Studio FRM-05 / CRM-01 — a contact a form creates says where it came from.
 *
 * Unit cases on the pure `leadSourceOf`. The real-app case (a public submit makes a
 * contact carrying its source, and a later submit does not rewrite it) is in
 * `forms-route.test.ts`.
 *
 * Sabotage (formsSubmissionSink.ts), one at a time: returning the raw `utm_source`
 * reds 2; using the whole referrer URL reds 3; skipping the form fallback reds 4;
 * not passing `leadSource` to `createContact` reds the `forms-route` case.
 *
 * ADR 1323 D5 (FRM-05) — the contact map's pure half (`formContactMap.ts`); the
 * real-app case (new contact filled, existing one untouched, suggestions accepted and
 * dismissed, a deleted definition dropped) is in `forms-route.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { leadSourceOf } from '../src/features/crm/formsSubmissionSink.js';
import { effectiveContactMap, formOrgVisible, mappedValuesOf, newContactFields, patchFor } from '../src/features/crm/formContactMap.js';
import type { FormDef } from '../src/features/forms/formsService.js';
import type { FieldDef } from '../src/features/crm/entities/fieldDefs.js';
import type { Contact } from '../src/features/crm/contactsService.js';
import type { ContactViewer } from '../src/features/crm/contactVisibility.js';

const FORM = { title: 'Spring offer' };

describe('leadSourceOf', () => {
  it('1. tags first: source, with the medium when there is one', () => {
    expect(leadSourceOf(FORM, { utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring' }, referrer: 'https://example.org/x' })).toBe('google / cpc');
    expect(leadSourceOf(FORM, { utm: { utm_source: 'newsletter' } })).toBe('newsletter');
  });

  it('2. a tag is cleaned and bounded: markup and control characters never reach the contact', () => {
    expect(leadSourceOf(FORM, { utm: { utm_source: '<script>alert(1)</script>', utm_medium: 'a\u0000b\nc' } })).toBe('script alert 1 script / a b c');
    const long = leadSourceOf(FORM, { utm: { utm_source: 'word '.repeat(40), utm_medium: 'other '.repeat(40) } });
    expect(long.length).toBeLessThanOrEqual(100); // the contact field's own limit
    expect(leadSourceOf(FORM, { utm: { utm_source: '<<>>' }, referrer: 'https://www.example.org/' })).toBe('example.org'); // nothing left: fall through
  });

  it('3. then the referring site: its host only, never the path or query', () => {
    expect(leadSourceOf(FORM, { referrer: 'https://www.Example.org/search?q=private+words&token=abc123' })).toBe('example.org');
    expect(leadSourceOf(FORM, { referrer: 'javascript:alert(1)' })).toBe('Form: Spring offer');
    expect(leadSourceOf(FORM, { referrer: 'not a url' })).toBe('Form: Spring offer');
  });

  it('4. then the form itself, so a form contact always has a source', () => {
    expect(leadSourceOf(FORM, {})).toBe('Form: Spring offer');
    expect(leadSourceOf(FORM, undefined)).toBe('Form: Spring offer');
    expect(leadSourceOf({ title: '' }, {})).toBe('Form');
  });
});

describe('ADR 1323 D5 — the contact map', () => {
  const form = (fields: Array<Partial<FormDef['fields'][number]> & { key: string; type: string }>, contactMap?: FormDef['contactMap']): FormDef =>
    ({ formId: 'form:1', tenantId: 't', orgId: 'o', title: 'F', status: 'published', fields: fields.map((f) => ({ label: f.key, required: false, ...f })), createToContact: true, createdBy: 'u', createdAt: '', updatedAt: '', ...(contactMap ? { contactMap } : {}) } as FormDef);
  const def = (key: string, type: string): FieldDef => ({ defId: key, tenantId: 't', orgId: '', entityType: 'contact', key, label: key, type, required: false } as FieldDef);
  const defs = new Map([def('plan', 'string'), def('visits', 'number'), def('vip', 'boolean')].map((d) => [d.key, d]));

  it('5. no map: the old rule — the first email question and the name and company keys, never a link-filled one', () => {
    expect(effectiveContactMap(form([{ key: 'name', type: 'text' }, { key: 'work', type: 'email' }, { key: 'other', type: 'email' }, { key: 'company', type: 'hidden' }])))
      .toEqual([{ field: 'name', to: 'name' }, { field: 'work', to: 'email' }]);
  });

  it('6. a link-filled answer never fills an identity, but may fill a custom field; lists join; a wrong type is dropped by name', () => {
    const f = form([{ key: 'who', type: 'hidden' }, { key: 'mail', type: 'email' }, { key: 'tags', type: 'multiselect' }, { key: 'n', type: 'text' }], [
      { field: 'who', to: 'name' }, { field: 'mail', to: 'email' }, { field: 'tags', to: 'custom:plan' }, { field: 'n', to: 'custom:visits' }, { field: 'who', to: 'custom:gone' },
    ]);
    const { values, dropped } = mappedValuesOf(f, { who: 'Mallory', mail: 'a@x.com', tags: ['a', 'b'], n: 'seven' }, defs);
    expect(values.map((v) => [v.to, v.value])).toEqual([['email', 'a@x.com'], ['custom:plan', 'a, b']]);
    expect(dropped).toEqual(['visits', 'gone']);
    expect(newContactFields(values)).toEqual({ name: 'a@x.com', email: 'a@x.com', custom: { plan: 'a, b' } }); // name falls back to the email
    expect(newContactFields([])).toBeNull();
  });

  it('7. a form answer is seen only through the contact\'s own client, or the reader\'s orgs for a not-assigned one', () => {
    const viewer = { all: false, admin: false, rootRead: false, rootWrite: false, readable: new Set(['b']), writable: new Set<string>() } as ContactViewer;
    expect(formOrgVisible(viewer, { orgId: 'a' }, 't', 'a')).toBe(true);
    expect(formOrgVisible(viewer, { orgId: 'a' }, 't', 'b')).toBe(false); // another client's form, even one the reader can read
    expect(formOrgVisible(viewer, {}, 't', 'b')).toBe(true);
    expect(formOrgVisible(viewer, {}, 't', 'c')).toBe(false);
    expect(formOrgVisible(viewer, {}, 't', 't')).toBe(false); // the workspace root needs rootRead
  });

  it('8. accepting changes only the chosen values; custom ones merge into the contact\'s own', () => {
    const contact = { contactId: 'c', tenantId: 't', name: 'A', customFields: { plan: 'pro', keep: 1 } } as unknown as Contact;
    expect(patchFor(contact, [{ to: 'phone', label: 'P', value: '+1555' }, { to: 'custom:plan', label: 'Plan', value: 'basic' }]))
      .toEqual({ phone: '+1555', customFields: { plan: 'basic', keep: 1 } });
    expect(patchFor(contact, [{ to: 'name', label: 'N', value: 'B' }])).toEqual({ name: 'B' });
  });
});

