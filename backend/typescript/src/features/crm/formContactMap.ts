/**
 * ADR 1323 D5 (Campaign Studio FRM-05) — what a form's answers say about a contact.
 *
 * Two readers, one rule:
 *  - the forms sink, which gives a NEW contact every mapped value;
 *  - the contact page's "This person sent new details", which shows an EXISTING contact
 *    the values its own submissions carry and lets a person accept them. An anonymous
 *    post never writes an existing contact (ADR 0627 D6): anyone can type another
 *    person's address.
 *
 * A link-filled (`hidden`) answer never fills an identity attribute (ADR 1323 D1); the
 * map refuses that at save, and the default rule reads through `answersWithoutHidden`.
 */
import { answersWithoutHidden } from '../forms/submissionSinks.js';
import {
  customFieldTakes,
  customKeyOf,
  listContactSubmissions,
  type ContactMapEntry,
  type ContactMapTarget,
  type FormDef,
  type Submission,
  type SubmissionValue,
} from '../forms/formsService.js';
import { contactVersion, type Contact } from './contactsService.js';
import type { FieldDef } from './entities/fieldDefs.js';
import type { ContactViewer } from './contactVisibility.js';
import { normalizeIdentifierValue } from './contactIdentityService.js';

type Attribute = 'name' | 'email' | 'phone' | 'company';
const ATTRIBUTES: readonly Attribute[] = ['name', 'email', 'phone', 'company'];
const MAX_TEXT_VALUE = 500;

/** The contact check for a form's answers (`resolveContactCustomFields`): no question
 *  maps to a field that points at a contact (`customFieldTakes`), so none is accepted. */
export const NO_FORM_CONTACT = async (): Promise<boolean> => false;

/** One mapped answer, before it meets a contact. */
export interface MappedValue { to: ContactMapTarget; field: string; value: string | number | boolean }

/** The map a form uses: its own, or the rule every form had before ADR 1323 (the first
 *  email question, and the questions keyed `name` and `company`). */
export function effectiveContactMap(form: FormDef): ContactMapEntry[] {
  if (form.contactMap?.length) return form.contactMap;
  const map: ContactMapEntry[] = [];
  const email = form.fields.find((f) => f.type === 'email');
  if (form.fields.some((f) => f.key === 'name' && f.type !== 'hidden')) map.push({ field: 'name', to: 'name' });
  if (email) map.push({ field: email.key, to: 'email' });
  if (form.fields.some((f) => f.key === 'company' && f.type !== 'hidden')) map.push({ field: 'company', to: 'company' });
  return map;
}

const text = (v: SubmissionValue | undefined): string | undefined => {
  if (typeof v === 'string') { const t = v.trim(); return t ? t.slice(0, MAX_TEXT_VALUE) : undefined; }
  if (Array.isArray(v)) { const t = v.filter((x) => typeof x === 'string' && x.trim()).join(', '); return t ? t.slice(0, MAX_TEXT_VALUE) : undefined; }
  return undefined;
};

/** The value one answer gives a contact custom field of type `defType`, or undefined
 *  when the answer is empty or the field does not take it. */
function customValue(defType: string, v: SubmissionValue | undefined): string | number | boolean | undefined {
  if (defType === 'number') return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  if (defType === 'boolean') return typeof v === 'boolean' ? v : undefined;
  return text(v);
}

/**
 * Every value a submission's answers give a contact, by the form's map. Identity
 * attributes read only what the visitor typed; a custom field may take a link-filled
 * answer (`hidden`), because it never says who someone is. Custom values are converted
 * for their definition here; whether the definition still takes them is
 * `validateContactCustom`'s question.
 */
export function mappedValuesOf(form: FormDef, posted: Submission['values'], defs: ReadonlyMap<string, FieldDef>): { values: MappedValue[]; dropped: string[] } {
  const typed = answersWithoutHidden(form, posted);
  const kinds = new Map(form.fields.map((f) => [f.key, f.type]));
  const values: MappedValue[] = [];
  const dropped: string[] = [];
  for (const entry of effectiveContactMap(form)) {
    const key = customKeyOf(entry.to);
    if (key === null) {
      const v = text(typed[entry.field]);
      if (v !== undefined) values.push({ to: entry.to, field: entry.field, value: v });
      continue;
    }
    const answer = posted[entry.field];
    if (answer === undefined || answer === '' || (Array.isArray(answer) && answer.length === 0)) continue;
    const def = defs.get(key);
    const kind = kinds.get(entry.field);
    const v = def && kind && customFieldTakes(def.type, kind) ? customValue(def.type, answer) : undefined;
    if (v === undefined) { dropped.push(key); continue; }
    values.push({ to: entry.to, field: entry.field, value: v });
  }
  return { values, dropped };
}

/** The fields a NEW contact is created with. Name falls back to the email, as before;
 *  with neither, there is no contact. */
export function newContactFields(values: readonly MappedValue[]): { name: string; email?: string; company?: string; phone?: string; custom: Record<string, string | number | boolean> } | null {
  const attr = (a: Attribute): string | undefined => {
    const v = values.find((m) => m.to === a)?.value;
    return typeof v === 'string' ? v : undefined;
  };
  const email = attr('email');
  const name = attr('name') ?? email;
  if (!name) return null;
  const company = attr('company');
  const phone = attr('phone');
  const custom: Record<string, string | number | boolean> = {};
  for (const m of values) { const k = customKeyOf(m.to); if (k !== null) custom[k] = m.value; }
  return { name, ...(email ? { email } : {}), ...(company ? { company } : {}), ...(phone ? { phone } : {}), custom };
}

// ── "This person sent new details" ────────────────────────────────────────

export interface SuggestedValue {
  to: ContactMapTarget;
  /** The question's label on the form, for the page. */
  label: string;
  value: string | number | boolean;
  /** What the contact holds now (absent: nothing). */
  current?: string | number | boolean;
}
export interface FormSuggestion {
  submissionId: string;
  formId: string;
  formTitle: string;
  submittedAt: string;
  /** The contact version (`contactVersion`) these values were compared against. An
   *  accept sends it back, and a contact edited since is refused (409), never overwritten. */
  contactVersion: string;
  values: SuggestedValue[];
}

/** What the contact holds for one target. `phone` is the read projection's derived one. */
function currentOf(contact: Contact, to: ContactMapTarget): string | number | boolean | undefined {
  const key = customKeyOf(to);
  if (key !== null) return contact.customFields?.[key];
  const a = to as Attribute;
  return a === 'phone' ? (contact as Contact & { phone?: string }).phone : contact[a];
}

/** Whether a suggested value is already what the contact holds. Email and phone compare
 *  the way the identity index does, so a case or spacing change is not "new". */
function same(to: ContactMapTarget, value: string | number | boolean, current: string | number | boolean | undefined): boolean {
  if (current === undefined) return false;
  if ((to === 'email' || to === 'phone') && typeof value === 'string' && typeof current === 'string') {
    try { return normalizeIdentifierValue(to, value) === normalizeIdentifierValue(to, current); } catch { return value === current; }
  }
  return value === current;
}

/** The client orgs whose forms a viewer may read through this contact: an assigned
 *  contact's own client, or, for a not-assigned one, the orgs the viewer can read. The
 *  same rule the touches read uses, so one client's people never see another client's
 *  form answers through a shared address. */
export function formOrgVisible(viewer: ContactViewer, contact: Pick<Contact, 'orgId'>, tenantId: string, orgId: string): boolean {
  if (contact.orgId) return orgId === contact.orgId;
  return viewer.all || (orgId === tenantId ? viewer.rootRead : viewer.readable.has(orgId));
}

/**
 * ADR 1323 D5 — the contact's submissions that carry details it does not hold, derived
 * on every read from the submissions, their forms' maps and the current record. Nothing
 * is stored. A value whose custom field is gone or no longer takes it is left out.
 */
export async function formSuggestionsFor(
  contact: Contact,
  viewer: ContactViewer,
  defs: ReadonlyMap<string, FieldDef>,
  validateCustom: (key: string, value: string | number | boolean) => Promise<boolean>,
): Promise<FormSuggestion[]> {
  const out: FormSuggestion[] = [];
  const version = contactVersion(contact);
  for (const { submission, form } of await listContactSubmissions(contact.tenantId, contact.contactId)) {
    if (!formOrgVisible(viewer, contact, contact.tenantId, form.orgId)) continue;
    const labels = new Map(form.fields.map((f) => [f.key, f.label || f.key]));
    const values: SuggestedValue[] = [];
    for (const m of mappedValuesOf(form, submission.values, defs).values) {
      const current = currentOf(contact, m.to);
      if (same(m.to, m.value, current)) continue;
      const key = customKeyOf(m.to);
      if (key !== null && !(await validateCustom(key, m.value))) continue;
      values.push({ to: m.to, label: labels.get(m.field) ?? m.field, value: m.value, ...(current !== undefined ? { current } : {}) });
    }
    // The contact version these were compared against: an accept must name it, so a
    // contact edited meanwhile is refused, never overwritten (review of #7567).
    if (values.length) out.push({ submissionId: submission.submissionId, formId: form.formId, formTitle: form.title, submittedAt: submission.createdAt, contactVersion: version, values });
  }
  return out;
}

/** The `updateContact` patch for the chosen values. Custom values are merged into the
 *  contact's own; only the chosen keys change. */
export function patchFor(contact: Contact, chosen: readonly SuggestedValue[]): { name?: string; email?: string; company?: string; phone?: string; customFields?: Record<string, string | number | boolean> } {
  const patch: { name?: string; email?: string; company?: string; phone?: string; customFields?: Record<string, string | number | boolean> } = {};
  let custom: Record<string, string | number | boolean> | undefined;
  for (const v of chosen) {
    const key = customKeyOf(v.to);
    if (key !== null) { custom ??= { ...(contact.customFields ?? {}) }; custom[key] = v.value; continue; }
    if (typeof v.value === 'string' && (ATTRIBUTES as readonly string[]).includes(v.to)) patch[v.to as Attribute] = v.value;
  }
  if (custom) patch.customFields = custom;
  return patch;
}

/** Whether a reader may dismiss this submission on this contact: it is one of the
 *  contact's open submissions and its form's client is visible through the contact. */
export async function dismissableBy(viewer: ContactViewer, contact: Contact, tenantId: string, submissionId: string): Promise<boolean> {
  return (await listContactSubmissions(tenantId, contact.contactId))
    .some(({ submission, form }) => submission.submissionId === submissionId && formOrgVisible(viewer, contact, tenantId, form.orgId));
}
