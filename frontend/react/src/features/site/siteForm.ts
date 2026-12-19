/**
 * ADR 1015 / ADR 0295 correction 2026-12-15 — what the visitor runtime adds to a
 * form the server rendered on a workspace's custom domain
 * (`backend …/features/forms/siteForm.ts`). The form already works without it.
 *
 *  - A conditional question shows only when it applies (ADR 0808), judged by the
 *    SPA form's own rule. A hidden one is not submitted. A step of a multi-page
 *    form (ADR 0558, a `<fieldset data-owp-step>`) that the answers skip is hidden
 *    with all its questions, which are then not submitted either.
 *  - At submit, and only when the visitor's decision allows analytics, the form
 *    carries the visitor key and the consent token. The decision is read at submit
 *    time, so a withdrawal a moment earlier counts. It also carries the campaign tags
 *    the visit arrived with, when they were on an earlier page. The server checks consent
 *    again before it links anything.
 */
import { formSteps, PAGE_BREAK, type FieldWhen } from '../../lib/formVisibility.js';
import { consentTokenFor, getVisitorKey } from './visitorConsent.js';
import { utmParams, visitSource } from './visitorSignal.js';

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
interface Question { key: string; when?: FieldWhen; required: boolean; box: HTMLElement; control: Control; type?: undefined; conditional: boolean }
/** ADR 0558 — a step marker, in document order among the questions. */
interface Step { key: string; when?: FieldWhen; box: HTMLElement; type: typeof PAGE_BREAK }

function whenOf(box: HTMLElement): FieldWhen | undefined {
  // Unreadable ⇒ no condition: the question (or step) stays visible, with its hint.
  try { return box.dataset.owpWhen ? (JSON.parse(box.dataset.owpWhen) as FieldWhen) : undefined; } catch { return undefined; }
}

function rowsOf(form: HTMLFormElement): Array<Question | Step> {
  const out: Array<Question | Step> = [];
  let stepConditional = false;
  for (const box of form.querySelectorAll<HTMLElement>('[data-owp-field], [data-owp-step]')) {
    const when = whenOf(box);
    if (box.dataset.owpStep) {
      stepConditional = when !== undefined;
      out.push({ key: box.dataset.owpStep, box, type: PAGE_BREAK, ...(when ? { when } : {}) });
      continue;
    }
    const control = box.querySelector<Control>('input, select, textarea');
    const key = box.dataset.owpField;
    if (!control || !key) continue;
    out.push({ key, box, control, required: box.dataset.owpRequired !== undefined, conditional: when !== undefined || stepConditional, ...(when ? { when } : {}) });
  }
  return out;
}

/** The value as the server will read it: an unticked box and an empty answer are absent. */
function valueOf(c: Control): string | true | undefined {
  if (c instanceof HTMLInputElement && c.type === 'checkbox') return c.checked ? true : undefined;
  return c.value === '' ? undefined : c.value;
}

function setHidden(form: HTMLFormElement, name: string, value: string | null | undefined): void {
  let input = form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${name}"]`);
  if (!value) { input?.remove(); return; }
  if (!input) {
    input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    form.append(input);
  }
  input.value = value;
}

/** Enhance every server-rendered form on the page. Returns a stop function. */
export function enhanceSiteForms(orgId: string, root: ParentNode = document): () => void {
  const stops: Array<() => void> = [];
  for (const form of root.querySelectorAll<HTMLFormElement>('form[data-owp-form]')) {
    const rows = rowsOf(form);
    const questions = rows.filter((r): r is Question => r.type === undefined);
    const show = (): void => {
      const values: Record<string, unknown> = {};
      for (const q of questions) values[q.key] = valueOf(q.control);
      const steps = formSteps(rows, values);
      const visible = new Set(steps.flatMap((st) => st.fields.map((q) => q.key)));
      const shownSteps = new Set(steps.map((st) => st.brk?.key));
      for (const r of rows) {
        if (r.type !== PAGE_BREAK || !r.when) continue;
        r.box.hidden = !shownSteps.has(r.key);
        const hint = r.box.querySelector<HTMLElement>('legend + [data-owp-when-hint]');
        if (hint) hint.hidden = true;
      }
      for (const q of questions) {
        if (!q.conditional) continue;
        const on = visible.has(q.key);
        q.box.hidden = !on;
        q.control.disabled = !on;
        q.control.required = on && q.required;
        // It is shown exactly when it applies, so the "used only when" note goes.
        const hint = q.box.querySelector<HTMLElement>('[data-owp-when-hint]');
        if (hint) hint.hidden = true;
      }
    };
    const onSubmit = (): void => {
      const key = getVisitorKey(orgId);
      setHidden(form, 'owp_session', key);
      setHidden(form, 'owp_consent', key ? consentTokenFor(orgId) : undefined);
      // The server wrote the tags of THIS address into the form. With analytics allowed,
      // a visit that arrived with tags on an earlier page still says so.
      if (key) for (const [k, v] of Object.entries(utmParams(visitSource(orgId).utm))) setHidden(form, `owp_${k}`, v);
    };
    show();
    form.addEventListener('input', show);
    form.addEventListener('change', show);
    form.addEventListener('submit', onSubmit);
    stops.push(() => {
      form.removeEventListener('input', show);
      form.removeEventListener('change', show);
      form.removeEventListener('submit', onSubmit);
    });
  }
  return () => { for (const s of stops) s(); };
}
