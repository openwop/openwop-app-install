/**
 * ADR 1322 D1 — which of a form's fields may be counted, without analytics
 * importing forms (the ADR 0630 import boundary; `publicFormPort.ts` is the same
 * shape). `forms` registers the reader at boot; analytics asks it when a form
 * event arrives and when the form-analysis read names fields.
 *
 * Countable = a field a visitor fills in on screen that the author did NOT mark
 * sensitive: never a hidden field (filled from the link), a page break, or a
 * field with a `sensitivity`. Only the key and the author's own label leave
 * forms; no answer ever does.
 */

export interface CountableField { key: string; label: string }

/** The form's countable fields in form order, or null when the form is not this
 *  org's (or forms is not loaded). */
export type FormFieldReader = (tenantId: string, orgId: string, formId: string) => Promise<CountableField[] | null>;

let reader: FormFieldReader | null = null;

export function registerFormFieldReader(r: FormFieldReader): void { reader = r; }

export async function readCountableFormFields(tenantId: string, orgId: string, formId: string): Promise<CountableField[] | null> {
  return reader ? reader(tenantId, orgId, formId) : null;
}
